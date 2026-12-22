# Protect a deployment with Python auth handlers
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/python-auth/auth.py applies-to=sdk -->

Write who may call a served agent, and what each caller may do, in Python with `omega_client.auth.Auth`. `omega serve` refuses unknown callers with 401 and applies your handlers' 403 and 404 refusals.

## When to use

- **Callers carry your own keys, sessions or identity-provider tokens** ([Identify each caller](#identify-each-caller)).
- **Callers may do different things**, such as readers who list threads and writers who create them ([Decide what each caller may do](#decide-what-each-caller-may-do)).
- **Your team writes Python**, and the auth should sit in the project beside the agent ([Name the file in the manifest](#name-the-file-in-the-manifest)).

## When not to use

- **Store access rules beyond per-user isolation need `storePolicy`:** write a JavaScript policy ([Native project authentication](../../deploy/project-auth.md)). For one private namespace per user, add `"storeScope": "principal"` to the manifest instead ([store policy](../../deploy/store-policy.md#per-user-isolation-with-storescope)).
- **You start the server from TypeScript:** pass the hooks to `startAgentServer` ([Add custom authentication](../../deploy/custom-auth.md)).
- **One shared token is enough:** leave out the declaration, and the deployment token admits callers ([Native project authentication](../../deploy/project-auth.md)).

## Before you start

- A project that `omega serve` runs, with an `omega.studio.json`.
- Python 3.10 or newer that can import `omega_client`: install the source package `sdks/python/omega_client` into it. `PYTHONPATH` does not reach your handlers: the server leaves every `PYTHON*` name out of the worker's environment.
- Which interpreter runs your handlers: `OMEGA_AUTH_PYTHON` when set, else the project's `.venv/bin/python`, else `python3`.

<details><summary>Source</summary>

The interpreter rule: `packages/agent-server/src/serve/auth/python-auth.ts:96-110`. The worker command and its environment: `packages/agent-server/src/serve/auth/python-auth.ts:165-175`. The names left out of that environment: `packages/agent-server/src/serve/auth/python-auth.ts:55-66`.

</details>

## Steps

<!-- steps -->
### Write the handlers file

<!-- include: examples/docs/how-to/deploy/python-auth/auth.py#L1-L12 -->
```python
# Protect a deployment with Python auth handlers: who may call, and what each caller may do.
import hmac

from omega_client.auth import Auth

# Demo keys only: look callers up in your own user store or identity provider.
API_KEYS = {
    "demo-key-alice": {"id": "alice", "attributes": {"role": "writer"}},
    "demo-key-bob": {"id": "bob", "attributes": {"role": "reader"}},
}

auth = Auth()
```

One `Auth` holds exactly one `authenticate` handler and any number of authorization handlers. The server imports this file once, at startup.

### Identify each caller

<!-- include: examples/docs/how-to/deploy/python-auth/auth.py#L15-L22 -->
```python
@auth.authenticate
def authenticate(request):
    presented = request["headers"].get("x-api-key")  # header names arrive lowercase
    if isinstance(presented, str):
        for key, user in API_KEYS.items():
            if hmac.compare_digest(presented.encode(), key.encode()):
                return user
    return None  # omega serve answers 401
```

`request` holds `method`, `pathname` and `headers`, not the body. A header value can be a string or a list, so check its type. Return `{"id": ..., "attributes": {...}}` with a nonblank `id`, or `None` to refuse with 401. A handler that raises also answers 401.

Verify what the caller presents; do not trust a name a header claims.

<details><summary>Source</summary>

The identity shape the worker accepts: `sdks/python/omega_client/src/omega_client/auth_serve.py:30-39`. The server's call and its checks: `packages/agent-server/src/serve/auth/python-auth.ts:320-327`, `packages/agent-server/src/serve/front-server.ts:1507-1518`. The 401 answer: `packages/agent-server/src/serve/front-server.ts:519-522`.

</details>

### Decide what each caller may do

<!-- include: examples/docs/how-to/deploy/python-auth/auth.py#L25-L35 -->
```python
@auth.on("threads:create")
def writers_create_threads(request):
    role = (request["principal"].get("attributes") or {}).get("role")
    if role == "writer":
        return {"allow": True}
    return {"allow": False, "status": 403, "reason": "Only writers create threads."}


@auth.on.threads.delete  # the same key as @auth.on("threads:delete")
def nobody_deletes_threads(request):
    return False  # shorthand for a 403 with the reason "Access denied"
```

`request` holds the operation's `resource`, `action`, `operationId`, `method`, `pathname` and the caller's `principal`. Handlers can be `async def`.

| Key | Example | Matches |
|---|---|---|
| `resource:action` | `auth.on("threads:create")`, `auth.on.threads.create` | One action on one resource |
| `resource` | `auth.on("runs")`, `auth.on.runs` | Every action on that resource |
| `*` | `auth.on("*")` | Everything else |

The most specific key decides; a request with no matching handler is allowed. Resources are `server`, `entries`, `assistants`, `threads`, `runs`, `receipts`, `datasets`, `experiments`, `dev`, `docs`, `store`, `metrics`, `crons`, `prompts`, `projects`, `annotationQueues` and `prices`; actions are `read`, `search`, `create`, `update`, `delete`, `create_run`, `cancel` and `stream`. `projects` and `prices` take `write`; `annotationQueues` takes only `read`, `write` and `delete`. Unknown or repeated keys raise `ValueError` at import.

| Return | Answer |
|---|---|
| `{"allow": True}` or `True` | The request goes on |
| `{"allow": False, "status": 403 or 404, "reason": "..."}` | That status, with `reason` as the error message |
| `False` | 403, "Access denied" |

<details><summary>Source</summary>

Keys and the decorator forms: `sdks/python/omega_client/src/omega_client/auth.py:8-29`, `sdks/python/omega_client/src/omega_client/auth.py:38-74`. Decisions and async handlers: `sdks/python/omega_client/src/omega_client/auth_serve.py:42-60`. The most specific handler: `packages/agent-server/src/serve/auth/actions.ts:594-599`. The refusal answer: `packages/agent-server/src/serve/front-server.ts:596-600`.

</details>

### Name the file in the manifest

Add `"auth": { "path": "./auth.py:auth" }` beside `entries` in `omega.studio.json`. The path starts with `./`, stays inside the project, ends in `.py`, and names the `Auth` after the colon.

### Start the server

Start `omega serve` the way you already do. It still needs its deployment token to start, such as `OMEGA_SERVE_TOKEN`, but with this declaration the token admits no one by itself: every protected request goes through `authenticate`, except the platform's own calls that also carry its separate credential ([the platform's service identity](../../deploy/project-auth.md#the-platforms-service-identity)).

Before opening its port, the server runs `python -m omega_client.auth_serve` in the project folder and waits up to 10 seconds for the handlers to load. Anything that fails stops startup with `Invalid project auth configuration`. Your `print` output and tracebacks go to the server's stderr, not to callers.

<details><summary>Source</summary>

The `.py` path rule: `packages/studio-protocol/src/manifest.ts:141`, `packages/agent-server/src/serve/auth/project-auth.ts:67-74`. The deployment token: `packages/agent-server/src/serve/front-server.ts:252-253`. Startup and the handshake: `packages/agent-server/src/serve/auth/python-auth.ts:13-17`, `packages/agent-server/src/serve/auth/python-auth.ts:295-309`. The worker's load and output streams: `sdks/python/omega_client/src/omega_client/auth_serve.py:63-73`, `sdks/python/omega_client/src/omega_client/auth_serve.py:97-125`.

</details>
<!-- /steps -->

## Check that it works

The test copies the keyless support-bot project, adds this `auth.py` and the declaration, starts a real `omega serve` on 127.0.0.1, and checks each answer:

| Caller | Request | Answer |
|---|---|---|
| No key, or an unknown key | List threads | 401 |
| `demo-key-bob` (reader) | List threads | 200 |
| `demo-key-bob` | Create a thread | 403, "Only writers create threads." |
| `demo-key-alice` (writer) | Create a thread | 201 |
| `demo-key-alice` | Delete that thread | 403, "Access denied" |
| No key | `/health` | 200 |

<!-- verified-by: examples/docs/how-to/deploy/python-auth/python-auth.test.ts -->
```bash
node scripts/docs/run-snippets.mjs --only python-auth
```

## Limits

> [!WARNING]
> **Limits.**
> - No `storePolicy`: an `Auth` cannot carry one. Use `"storeScope": "principal"` for per-user store isolation, or a JavaScript policy for other store rules.
> - Trusted deployment code: the handlers are not isolated, run with the server's permissions, and see every header as sent, including `Authorization`.
> - One call at a time, each with a 5-second deadline that includes waiting behind earlier calls.
> - A worker that exits is not restarted: every protected request before the next server restart answers 401.
> - An authorization handler that raises, times out or returns anything else answers 500, "Project authorization is unavailable.", as a throwing JavaScript handler does.

<details><summary>Source</summary>

Deadlines, the single slot and the fixed message: `packages/agent-server/src/serve/auth/python-auth.ts:13-17`, `packages/agent-server/src/serve/auth/python-auth.ts:258-267`, `packages/agent-server/src/serve/auth/python-auth.ts:311-319`, `packages/agent-server/src/serve/auth/python-auth.ts:328-341`. The 500 answer: `packages/agent-server/src/serve/front-server.ts:256-263`. Trust and no store policy: `packages/agent-server/src/serve/auth/project-auth.ts:41-45`, `packages/agent-server/src/serve/auth/project-auth.ts:86`.

</details>

## If something goes wrong

- **`Invalid project auth configuration` at startup.** The interpreter cannot import `omega_client` or your file, the export is not an `Auth` with an `authenticate` handler, or loading took over 10 seconds. The traceback is in the server's stderr.
- **The wrong Python runs.** Set `OMEGA_AUTH_PYTHON`, or create the `.venv` inside the project folder.
- **Every request answers 401.** Read header names in lowercase. If the server's stderr shows the worker exited, restart the server.
- **500, "Project authorization is unavailable."** An authorization handler raised, ran past 5 seconds, or returned something other than a bool or a decision; a refusal needs status 403 or 404 and a string `reason`.

## Related

<!-- cards -->
- [Native project authentication](../../deploy/project-auth.md): the manifest declaration, and the JavaScript policy with `storePolicy`.
- [Add custom authentication](../../deploy/custom-auth.md): the same hooks, passed to `startAgentServer`.
- [Deploy from Python](deploy-from-python.md): create and roll back deployments from Python.
<!-- /cards -->
