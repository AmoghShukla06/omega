# JavaScript deployment client
<!-- page: type=reference status=ready applies-to=sdk -->

`DeploymentClient` manages project deployments through a control plane that speaks `omega-deploy/1`. **Available in the SDK source; npm publication pending.** At the cited revision, both `@omega/sdk` and `@omega/agent-server` have `private: true`. The imports below describe the source package surface, not a package-installation procedure.[^exports]

This client creates and inspects deployments, reads revision history, requests rollbacks and streams deployment logs. It is separate from `connect(url, { token })` and `asTool`, which call the deployed agent's runtime. For threads and runs, use [Call a deployed agent from code](../../deploy/connect-to-a-deployment.md), not the control-plane client.[^runtime]

## Prerequisites and constructor

Use an existing compatible control plane, its base URL and its control-plane bearer token. The deployed project's runtime access token is a different credential. The SDK package declares Node.js `>=22.13`.[^connection]

Import `DeploymentClient`, `DeploymentClientError` and the `DeploymentCreateInput` type from `@omega/sdk`. Construct `client` with `new DeploymentClient(options: DeploymentClientOptions)`, supplying your control plane's `baseUrl` and `token` through your application's credential handling. These instructions describe source behavior, not an executed example.[^connection]

| Option | Type | Meaning |
| --- | --- | --- |
| `baseUrl` | `string` | Required control-plane base URL. HTTPS, or HTTP to loopback; no embedded credentials, query or fragment. A path prefix is retained. |
| `token` | `string` | Required raw token text, not an options object, token-file path or `Bearer ` prefix. Must be nonempty printable ASCII on one line. The client adds `Authorization: Bearer <token>`. |
| `timeoutMs` | `number` | Optional per-request timeout, including the response body; default `30_000`. Must be finite and positive; capped at `2_147_483_647`. For logs it covers opening the stream, not its open lifetime. |
| `fetch` | `(input: string, init: RequestInit) => Promise<Response>` | Optional transport; defaults to global `fetch`. A custom transport needs to honor the supplied abort signal and redirect policy. |

Requests use `{baseUrl}/workspace/deployments`. JSON requests send `Accept: application/json`; logs send `Accept: text/event-stream`. The client requests `redirect: "error"`. A request deadline or disconnected log reader is not evidence that a deployment operation or an agent run was cancelled.[^transport]

## Six method signatures

These are the method signatures in the implementation. `logs` returns an async iterable; the other five return promises.[^methods]

| Signature | Result and waiting behavior |
| --- | --- |
| `create(input: DeploymentCreateInput): Promise<DeploymentView>` | Uploads a bundle and polls for `live` or `failed`. Resolves with a live view; a failed deployment rejects. |
| `list(): Promise<readonly DeploymentSummary[]>` | One collection read. Returns an array, not the HTTP `{ deployments: [...] }` wrapper. |
| `get(id: string): Promise<DeploymentDetail>` | One deployment read, including revision history and operation metadata. |
| `revisions(id: string): Promise<DeploymentRevisions>` | Reads `get(id)` and selects its revision fields; no separate revisions-list endpoint. |
| `rollback(id: string, revision: number, options: DeploymentRollbackOptions): Promise<DeploymentDetail>` | One change request. Returns the response detail without polling for rollback completion. |
| `logs(id: string, options: DeploymentLogOptions): AsyncIterable<DeploymentLogEvent>` | Reads SSE log events. Reconnection is opt-in through `follow: true`. |

`DeploymentView` is the implementation's return-type name; it is not a named type export of `@omega/sdk` at this revision. Use inference or `Awaited<ReturnType<DeploymentClient["create"]>>` in consumer code. The other types named in this table are SDK type exports.[^exports]

## Create from a prepared project bundle

`create` takes a prepared project bundle, not a source directory, agent object, path string or previously uploaded artifact ID. Supply a value of type `DeploymentCreateInput["bundle"]` from your project-bundling integration.[^create]

The upload reads the bundle's `archive`, `sha256` and `contentSha256`. It serializes the archive as base64 with `format: "tar+gzip"` and its byte length. `sha256` describes the gzip bytes; `contentSha256` describes the uncompressed tar. These fields describe real prepared bytes, not placeholder hashes. The client builds the `protocol: "omega-deploy/1"` JSON request internally, with `kind: "project"` when `image` is omitted; supplying a digest-pinned `image` selects `kind: "image"`.[^bundle]

Call `client.create` with `name`, the prepared `bundle` and your application's credential-storage callback as `onAccessToken`. Set `studio: true` to request Studio; use `onStatus(view)` to observe the deployment's `id`, `revision` and `status`. The default overall wait and poll interval are `600_000` and `1_000` milliseconds. If the initial create response includes a nonempty access token, `onAccessToken(token, id?)` is awaited before strict view parsing and polling. That token belongs to the served project. A malformed response can leave `id` undefined, and callback failure rejects the call. Returned deployment views exclude `accessToken`.[^create-token]

### Create input

`DeploymentCreateInput` is `ControlPlaneDeployOptions` with `baseUrl`, `token` and `fetch` omitted: the constructor owns the connection.[^create]

| Field | Type / default | Meaning |
| --- | --- | --- |
| `name` | Required `string` | Lowercase letters, digits and dashes, starting with a letter; at most 40 characters. |
| `bundle` | Required `DeploymentCreateInput["bundle"]` | Prepared project bundle described above. |
| `image` | Optional `string` | Digest-pinned image reference; selects an image deployment while retaining the required bundle. Omit for a project deployment. |
| `env` | Optional `Readonly<Record<string, string>>`; `{}` | Plain, nonsecret project settings. |
| `secretRefs` | Optional `readonly string[]`; `[]` | Secret names for the control plane to resolve, not secret values. |
| `studio` | Optional `boolean`; `false` | Sets the request's `serve.studio`. |
| `timeoutMs` | Optional `number`; `600_000` | Overall create-and-wait deadline, distinct from the constructor's per-request timeout. |
| `pollMs` | Optional `number`; `1_000` | Delay between status polls. |
| `onStatus` | Optional `(view: DeploymentView) => void` | Called after the initial response and on a reported status or revision change. |
| `onAccessToken` | Optional `(token: string, id?: string) => void \| Promise<void>` | Receives a create-response access token if supplied by the control plane. |

Create performs a POST and, for a nonterminal response, repeated GETs of the returned deployment ID. Polling is built into this method: there is no `wait: false` option in its input type. `pollMs` changes the polling delay, not that behavior. The initial HTTP acceptance is distinct from the later `live` result.[^create-wait]

The upload sends an `Idempotency-Key` derived from the name, bundle content digest, sorted settings, normalized secret names, Studio selection and the image reference when supplied. `create` has no caller-supplied `idempotencyKey` option. This describes the outgoing key, not a server-side deduplication or safe-retry promise.[^keys]

## List, get and read revisions

IDs used by these methods must contain 1–128 ASCII letters, digits, dashes or underscores. Use an ID returned by the control plane, rather than treating a deployment name as its ID.[^ids]

Await `client.list()` for deployment summaries, including each `id`, `name` and `status`. Await `client.get(id)` for detail including `status`, `liveRevision` and `operation`. `client.revisions(id)` performs a second GET and returns history entries with `revision`, `status` and `live`.

These are reads, not completion waiters. If you already have `detail`, use `detail.revisions` to avoid the second request.[^methods]

### Response shapes

- **Create view:** `id`, `name`, `revision`, `status`, nullable `url`, `studioUrl` and `message`, plus supported optional metadata. Deployment status is `queued`, `building`, `deploying`, `live` or `failed`.
- **`DeploymentSummary`:** the view fields plus nullable `liveRevision`, `revisionCount`, `createdAt` and `updatedAt`.
- **`DeploymentDetail`:** summary fields plus `revisions` and nullable `operation`. Revision entries are sorted by descending revision number; an omitted history becomes an empty array.
- **`DeploymentRevisions`:** `{ id, name, liveRevision, revisions }`. A revision has `revision`, `status`, `live`, nullable `message`, `changeMessage`, `createdAt`, `liveAt`, `failedAt`, and nullable `bundle: { sha256, files }`. Revision status also admits `superseded` and `unknown`.
- **`DeploymentOperation`:** `action`, `revision`, `status`, nullable `message`, `startedAt` and `endedAt`. Unrecognized action or status values map to `unknown`.[^responses]

See the [Deployments API](../../deploy/deployments-api.md) for the HTTP contract. The SDK returns parsed shapes rather than exposing the complete raw response.

## Request a rollback

`revision` is the target revision number. Required `options.expectLive` is the revision you observed serving; the client sends it as `expectedRevision`. Both numbers are positive safe integers. `reason` and `idempotencyKey` are optional.[^rollback]

First await `client.get(id)` and check `liveRevision`. If it is `null`, stop rather than inventing an expected revision. Otherwise, call `client.rollback(id, targetRevision, options)` with `expectLive` set to that observed revision, plus your optional `reason` and `idempotencyKey`. Inspect the returned `status`, `liveRevision` and `operation`.

Choose a key for the intended change. If omitted, the client generates a fresh `omega-rollback-...` key for that call. An explicit key must be 1–256 printable ASCII characters with no leading or trailing spaces. The request body contains `expectedRevision` and the optional `reason`; the key is an HTTP header.[^rollback]

A successful HTTP response, including `202`, does not establish completed rollback. This method returns the response detail without a completion loop. `get(id)` provides a subsequent observation; decide based on the reported status, live revision and operation. A conflict is a refusal to handle explicitly, not an instruction to replay a change automatically.[^rollback]

## Read build or runtime logs

`logs` reads `GET /workspace/deployments/{id}/logs` as server-sent events and yields a discriminated union:[^logs]

- `kind: "line"`: `{ seq, at, line, source, revision }`, with nullable numeric `seq` and `revision`; `source` is `"build"` or `"runtime"`.
- `kind: "end"`: `{ reason }`, followed by the end of iteration.

Consume `client.logs(id, options)` with `for await`. For build logs, set `source: "build"`, optionally select a `revision`, and enable reconnection with `follow: true`. For runtime history without reconnection, use `source: "runtime"`, `tail: 100` and `follow: false`. Pass `signal` in either case. Read `at` and `line` only on `kind: "line"` events; an `end` event carries `reason`.

Pass an `AbortController`'s signal and call its `abort()` to stop reading. With the default fetch transport, caller abort ends log iteration without an error. This stops the reader; it does not issue a deployment-stop or runtime-run cancellation request.[^log-control]

| Log option | Scope and default |
| --- | --- |
| `source` | Required `"build"` or `"runtime"`. |
| `revision` | Build log revision; optional positive safe integer. Omission delegates revision selection to the control plane. |
| `after` | Initial build-log sequence cursor; optional nonnegative safe integer. |
| `tail` | Runtime history line count; optional nonnegative safe integer. Omission delegates the initial count to the control plane. |
| `follow` | Defaults to `false`. Enables reconnection after a dropped stream; also sets the runtime request's `follow` query parameter. |
| `signal` | Optional `AbortSignal` for stopping iteration. |
| `maxReconnects` | Defaults to `5` consecutive reconnects without a new line; optional nonnegative safe integer. A received log line resets the counter. |
| `reconnectDelayMs` | Defaults to `1_000`; optional nonnegative safe integer. |

With `follow: true`, build-log reconnects send `Last-Event-ID` from the last numeric SSE ID or line sequence. Runtime reconnects request `tail=0`; they have no sequence-based replay cursor. These are cursor/request behaviors, not gap-free delivery or duplicate-suppression promises.[^log-control]

The first connection failure or refusal ends the call. During reconnection, HTTP `429`, `502`, `503` and `504` can be retried within the reconnect budget. The delay is the greater of `reconnectDelayMs` and the reported retry delay capped at 60 seconds. Other refusals and malformed log events fail the stream. Without follow, a close before an `end` event raises `stream_closed`; exhausting the reconnect budget also raises `stream_closed`. Once a valid stream opens, the constructor timeout timer is removed, so use `signal` to bound how long your application reads.[^log-control]

## Handle errors and time limits

Management reads, rollback and log processing use `DeploymentClientError` for their categorized client failures. It extends `Error` through the implementation's `ControlPlaneError` and exposes:[^errors]

| Field | Meaning |
| --- | --- |
| `code` | `DeploymentClientErrorCode`, such as `invalid_request`, `network`, `timeout`, `conflict` or `invalid_response`. |
| `status` | HTTP status when supplied; otherwise `undefined`. The instance field is `status`, not `httpStatus`. |
| `serverCode` | Parsed server identifier or `null`. |
| `liveRevision` | A live revision reported with a refused change, or `null`. |
| `retryAfterSeconds` | Parsed retry-delay information or `null`; not an automatic management-request retry. |
| `timedOut` | `true` when this client's error code is `timeout`. |

Catch errors around an awaited management request such as `client.get(id)`. Narrow an unknown error with `error instanceof DeploymentClientError` before reading `code`, `status`, `serverCode`, `liveRevision` or `retryAfterSeconds`. Preserve or rethrow errors outside that class rather than assuming those fields exist.

HTTP `400`, `401`, `403`, `404`, `409`, `429` and `503` map respectively to `bad_request`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `rate_limited` and `unavailable`. Other 5xx responses map to `server_error`; other refusals map to `refused`. Local validation and response parsing also use `invalid_request` and `invalid_response`. Log termination can use `stream_closed`; the exported code union additionally includes `ambiguous` for the client's name-lookup method.[^errors]

**Create has a different error path.** It delegates to `deployToControlPlane`, which can reject with `ControlPlaneError`, `DeployProtocolError` or a callback error rather than `DeploymentClientError`. Invalid constructor input also uses `DeployProtocolError`. Those two implementation error classes are not named exports of `@omega/sdk` in the cited facade. Do not assume that every failure has a `.code` or passes `instanceof DeploymentClientError`.[^create-errors]

The constructor timeout applies separately to the create upload and each status request; the create input timeout covers the overall wait. For create, `failed` and deadline expiry reject instead of returning a successful completion result. A timeout does not establish whether the server accepted or completed a change, and this client-side deadline does not issue a server cancellation. `list`, `get`, `revisions` and `rollback` do not automatically retry failed requests; log-follow reconnection is the specific exception described above.[^create-wait][^transport][^log-control]

## Related references

- [Deployments API](../../deploy/deployments-api.md): control-plane HTTP requests and responses.
- [Call a deployed agent from code](../../deploy/connect-to-a-deployment.md): the separate runtime `connect` and `asTool` APIs.
- [SDK and core exports](../sdk-api.md): source export index.

## Source citations

All implementation citations below refer to the current release source tree. They establish source behavior, not execution of these examples.

[^exports]: Source: `packages/sdk/src/index.ts:351-352`; `packages/sdk/src/deployments.ts:2-11`; `packages/sdk/package.json:2-4`; `packages/sdk/package.json:21-25`; `packages/agent-server/package.json:2-20`.

[^runtime]: Source: `packages/sdk/src/index.ts:97-100`; `packages/sdk/src/index.ts:351-352`; `docs/public-docs/deploy/connect-to-a-deployment.md:22-38`; `docs/public-docs/deploy/connect-to-a-deployment.md:111-133`.

[^connection]: Source: `packages/agent-server/src/deploy/client.ts:74-85`; `packages/agent-server/src/deploy/client.ts:911-928`; `packages/agent-server/src/deploy/client.ts:1278-1280`; `packages/agent-server/src/deploy/client.ts:3402-3410`; `packages/agent-server/src/deploy/protocol.ts:345-373`; `packages/agent-server/src/deploy/control-plane.ts:26`; `packages/sdk/package.json:64-66`; `docs/public-docs/deploy/deployments-api.md:8-12`.

[^transport]: Source: `packages/agent-server/src/deploy/client.ts:901-908`; `packages/agent-server/src/deploy/client.ts:1690-1757`; `packages/agent-server/src/deploy/client.ts:1678-1683`; `packages/agent-server/src/deploy/client.ts:1835-1843`; `packages/agent-server/src/deploy/client.ts:3155-3169`.

[^methods]: Source: `packages/agent-server/src/deploy/client.ts:549-557`; `packages/agent-server/src/deploy/client.ts:584-588`; `packages/agent-server/src/deploy/client.ts:930-1004`; `packages/agent-server/src/deploy/client.ts:1231-1261`; `packages/agent-server/src/deploy/control-plane.ts:326-433`.

[^create]: Source: `packages/agent-server/src/deploy/client.ts:95-96`; `packages/agent-server/src/deploy/client.ts:901-908`; `packages/agent-server/src/deploy/control-plane.ts:28-55`; `packages/agent-server/src/deploy/control-plane.ts:65-83`; `packages/agent-server/src/deploy/protocol.ts:85-90`.

[^bundle]: Source: `packages/agent-server/src/deploy/protocol.ts:16-41`; `packages/agent-server/src/deploy/control-plane.ts:65-83`.

[^create-token]: Source: `packages/agent-server/src/deploy/control-plane.ts:50-54`; `packages/agent-server/src/deploy/control-plane.ts:352-369`; `packages/agent-server/src/deploy/control-plane.ts:593-610`; `packages/agent-server/src/deploy/protocol.ts:163-208`; `docs/public-docs/deploy/deployments-api.md:8-10`; `docs/public-docs/deploy/deployments-api.md:84`.

[^create-wait]: Source: `packages/agent-server/src/deploy/control-plane.ts:28-55`; `packages/agent-server/src/deploy/control-plane.ts:326-433`; `packages/agent-server/src/deploy/client.ts:901-908`.

[^keys]: Source: `packages/agent-server/src/deploy/control-plane.ts:287-321`; `packages/agent-server/src/deploy/control-plane.ts:352-362`.

[^ids]: Source: `packages/agent-server/src/deploy/client.ts:1271-1276`; `packages/agent-server/src/deploy/client.ts:3361-3369`.

[^responses]: Source: `packages/agent-server/src/deploy/protocol.ts:13-14`; `packages/agent-server/src/deploy/protocol.ts:43-66`; `packages/agent-server/src/deploy/protocol.ts:259-287`; `packages/agent-server/src/deploy/client.ts:100-148`; `packages/agent-server/src/deploy/client.ts:1981-2230`.

[^rollback]: Source: `packages/agent-server/src/deploy/client.ts:394-403`; `packages/agent-server/src/deploy/client.ts:1949-1956`; `packages/agent-server/src/deploy/client.ts:1241-1261`; `packages/agent-server/src/deploy/client.ts:1916-1925`; `packages/sdk/src/deployments.test.ts:116-127`; `packages/sdk/src/deployments.test.ts:146-151` (synthetic transport assertions, not a live rollback).

[^logs]: Source: `packages/agent-server/src/deploy/client.ts:352-392`; `packages/agent-server/src/deploy/client.ts:386-405`; `packages/agent-server/src/deploy/client.ts:1012-1022`; `packages/agent-server/src/deploy/client.ts:3331-3367`.

[^log-control]: Source: `packages/agent-server/src/deploy/client.ts:854-861`; `packages/agent-server/src/deploy/client.ts:1816-1915`; `packages/agent-server/src/deploy/client.ts:3156-3163`; `packages/agent-server/src/deploy/client.ts:3167-3200`; `packages/agent-server/src/deploy/client.ts:3332-3357`.

[^errors]: Source: `packages/agent-server/src/deploy/client.ts:825-884`; `packages/agent-server/src/deploy/client.ts:1745-1794`; `packages/agent-server/src/deploy/client.ts:1900-1911`; `packages/agent-server/src/deploy/client.ts:3036-3129`; `packages/agent-server/src/deploy/control-plane.ts:57-67`.

[^create-errors]: Source: `packages/agent-server/src/deploy/client.ts:930-971`; `packages/agent-server/src/deploy/control-plane.ts:57-67`; `packages/agent-server/src/deploy/control-plane.ts:326-433`; `packages/agent-server/src/deploy/control-plane.ts:470-611`; `packages/sdk/src/deployments.ts:2-11`.
