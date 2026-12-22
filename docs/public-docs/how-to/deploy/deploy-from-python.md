# Deploy from Python
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/deploy-from-python/deploy.py applies-to=sdk -->

Create, read and roll back deployments from Python, and choose their region, with `omega_client.deployments`.

## When to use

- **A Python script or CI job deploys a folder** ([Deploy a folder](#deploy-a-folder)), or a bundle built earlier ([Deploy a prebuilt bundle](#deploy-a-prebuilt-bundle)).
- **A job rolls back without undoing someone else's change** ([Roll back, fenced on the live revision](#roll-back-fenced-on-the-live-revision)).
- **Deployments run in more than one region** ([Choose a region](#choose-a-region)).

## When not to use

- **From a terminal:** use `omega deploy` ([Deployments quickstart](../../deploy/quickstart.md)).
- **To call a deployed agent:** use [Connect from Python](../../deploy/connect-from-python.md).
- **For health, token rotation, or a log you follow as it grows:** use `omega deploy` or the [Deployments API](../../deploy/deployments-api.md). `DeploymentClient.logs(id, source="build" | "runtime")` reads a log once, to its end, and `DeploymentClient.delete(id)` deletes a deployment and returns its deletion receipt.

## Before you start

- Python 3.10 or newer with the client installed: `pip install omega-client`, or `pip install ./sdks/python/omega_client` from a checkout.
- A control plane URL and workspace token, read here from `CONTROL_PLANE` and `OMEGA_CONTROL_PLANE_TOKEN`.
- A project folder that `omega deploy` accepts.

## Steps

<!-- steps -->
### Connect to the control plane

<!-- include: examples/docs/how-to/deploy/deploy-from-python/deploy.py#L1-L14 -->
```python
# Deploy from Python: create, read, roll back and choose a region with omega_client.deployments.
import os
import time

from omega_client.bundle import bundle_project
from omega_client.deployments import DeploymentClient, DeploymentClientError


def control_plane(region=None):
    token = os.environ["OMEGA_CONTROL_PLANE_TOKEN"]
    if region is None:
        return DeploymentClient(os.environ["CONTROL_PLANE"], token)
    # The endpoint comes from OMEGA_DEPLOY_REGION_ENDPOINTS, never from a server's answer.
    return DeploymentClient(None, token, region=region)
```

The URL is `https`, or plain `http` to this machine only. Each call is one request under a total deadline (`timeout=`, 30 seconds by default), with no redirects, proxies or cookies.

### Deploy a folder

<!-- include: examples/docs/how-to/deploy/deploy-from-python/deploy.py#L17-L22 -->
```python
def deploy_folder(client, name, folder, save_access_token, poll_seconds=2.0):
    view = client.create_from_directory(name, folder, on_access_token=save_access_token)
    while view["status"] not in ("live", "failed"):
        time.sleep(poll_seconds)
        view = client.get(view["id"])
    return view
```

`create_from_directory` bundles the folder as the JavaScript bundler does, then sends one create. It leaves out local state (`.omega`), installed dependencies (`node_modules`, `.venv`), build output (`dist`), version control, files that commonly hold secrets (`.env`, keys, `secrets/`), the dotenv file `langgraph.json` names, and what `.dockerignore` and `.omegaignore` list. It logs those names as a warning; `bundle_project(folder).excluded` adds each reason.

A file whose text looks like a private key, a provider key or a connection URI with a password raises `BundleError` before any request, as `omega deploy` refuses it. `.env.example`, `*.sample` and `*.template` files are not checked; `allow_secret_files=["tests/fixture.txt"]` skips the files it names.

Poll `get` until the status is `live` or `failed`. A new deployment's access token goes only to `on_access_token(token, deployment_id)`.

### Deploy a prebuilt bundle

<!-- include: examples/docs/how-to/deploy/deploy-from-python/deploy.py#L25-L32 -->
```python
def deploy_bundle(client, name, folder, save_access_token):
    bundle = bundle_project(folder)
    print(f"{len(bundle.files)} files, content sha256 {bundle.content_sha256[:12]}")
    return client.create(
        name, bundle.archive, content_sha256=bundle.content_sha256,
        env={"LOG_LEVEL": "info"}, secret_refs=["OPENAI_API_KEY"],
        on_access_token=save_access_token,
    )
```

`create` takes the archive and `content_sha256`, the sha256 of its uncompressed tar. `secret_refs` sends secret names, not values. Both clients reject deployment- and host-reserved names in `env` and `secret_refs` before sending.

The Idempotency-Key includes the name, `content_sha256` and settings, not the archive digest. Repeating the same inputs normally sends the same key. After an upgrade from a Python release that omitted `OMEGA_SERVE_NO_STUDIO`, a retry with `studio=False` sends a new key and can create a second deployment. Check the deployment status before retrying after a lost response.

### List and read deployments

<!-- include: examples/docs/how-to/deploy/deploy-from-python/deploy.py#L35-L38 -->
```python
def show_deployments(client):
    for item in client.list():
        live = item["liveRevision"] or "-"
        print(f'{item["name"]:<16} {item["status"]:<9} revision {item["revision"]}, live {live}')
```

`list()` returns summaries. `get(id)` adds the revisions, newest first, and the last operation; `revisions(id)` returns only `id`, `name`, `liveRevision` and `revisions`.

### Roll back, fenced on the live revision

<!-- include: examples/docs/how-to/deploy/deploy-from-python/deploy.py#L41-L52 -->
```python
def roll_back(client, deployment_id, reason):
    history = client.revisions(deployment_id)
    live = history["liveRevision"]
    before = [item["revision"] for item in history["revisions"] if item["status"] == "superseded"]
    if live is None or not before:
        raise SystemExit(f"{history['name']}: no earlier revision to roll back to")
    try:
        return client.rollback(deployment_id, before[0], expect_live=live, reason=reason)
    except DeploymentClientError as error:
        if error.server_code == "revision_conflict" and error.live_revision is not None:
            print(f"Revision {error.live_revision} went live first: read it again, then decide.")
        raise
```

`rollback` sends `expectedRevision`, the revision you saw live, so it is refused, with `error.live_revision`, if another went live meanwhile. Each call uses a fresh Idempotency-Key; to repeat an uncertain rollback, pass the same `idempotency_key=`.

### Choose a region

Set `OMEGA_DEPLOY_REGION_ENDPOINTS` to a JSON object such as `{"eu":"https://eu.control-plane.example.com"}`; then `control_plane("eu")` uses that endpoint.

| Rule | Detail |
|---|---|
| Names | 2 to 8 lowercase letters |
| Endpoints | `https`, or `http` only to `127.0.0.1`, `[::1]` or `localhost`; no credentials, query, fragment or whitespace |
| Checked | The whole map, whenever it is set, before any request |
| `base_url` | `None`, or the same endpoint |
| Sent | `region` in each create body and its Idempotency-Key; `?region=` on `list()` and `get()` |

A plane serving another region refuses with `wrong_region`.

### Act on a refusal

<!-- include: examples/docs/how-to/deploy/deploy-from-python/deploy.py#L55-L68 -->
```python
def next_step(error):
    """What to do after a refusal. The client never repeats a request, and neither does this."""
    if error.server_code == "wrong_region":
        asked = error.requested_region
        region = "the requested region" if asked is None else f"region {asked}"
        if error.endpoint is None:
            return f"{region.capitalize()} is served elsewhere: ask its operator for the endpoint."
        return f"Check {error.endpoint}, then add it for {region} to OMEGA_DEPLOY_REGION_ENDPOINTS."
    if error.code == "conflict":
        return "Read the deployment again, then decide again."
    if error.code == "rate_limited":
        wait = error.retry_after_seconds
        return "Try again later." if wait is None else f"Try again in {wait} s."
    return str(error)
```

Every failure raises `DeploymentClientError`:

| Attribute | What it holds |
|---|---|
| `code` | The category: `bad_request`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `rate_limited`, `unavailable`, `server_error`, `refused`, `timeout`, `network`, `stream_closed` (a log stream that closed before its end event), `invalid_request` or `invalid_response` |
| `status` | The HTTP status of a refusal |
| `server_code` | The control plane's own error code, such as `revision_conflict`, `deployment_busy` or `wrong_region` |
| `live_revision` | The revision a refused change reports as live |
| `retry_after_seconds` | From a 429's body or its `Retry-After` header |
| `requested_region`, `endpoint` | From a `wrong_region` refusal: the region you asked for, and that region's endpoint when the control plane names one |

Messages do not repeat the token or the server's text; `endpoint` is set only when it is safe to print.
<!-- /steps -->

<details><summary>Source</summary>

The client's constructor and region selection: `sdks/python/omega_client/src/omega_client/deployments.py:235-261`, with the map's checks at `sdks/python/omega_client/src/omega_client/deployments.py:85-111`. Create, its access token and `create_from_directory`: `sdks/python/omega_client/src/omega_client/deployments.py:278-305`. `list`, `get` and `revisions`: `sdks/python/omega_client/src/omega_client/deployments.py:263-276`, `sdks/python/omega_client/src/omega_client/deployments.py:307-309`. The fenced rollback and its key: `sdks/python/omega_client/src/omega_client/deployments.py:311-330`. `delete` and `logs`: `sdks/python/omega_client/src/omega_client/deployments.py:332-359`. Refusal facts and messages: `sdks/python/omega_client/src/omega_client/deployments.py:66-83`, `sdks/python/omega_client/src/omega_client/deployments.py:417-428`. The bundler and its limits: `sdks/python/omega_client/src/omega_client/bundle.py:340-406`. What it leaves out by name: `sdks/python/omega_client/src/omega_client/bundle.py:32-81`; by the `langgraph.json` `env` file: `sdks/python/omega_client/src/omega_client/bundle.py:97-122`; by the ignore files: `sdks/python/omega_client/src/omega_client/bundle.py:257-298`. The check of a file's text: `sdks/python/omega_client/src/omega_client/bundle.py:131-186`.

</details>

## Check that it works

The test runs these functions, with no key, against a local stand-in control plane: every step above, a refused rollback, and `wrong_region` and 429 refusals, each sent once. It also compares `content_sha256` with the JavaScript bundler's.

<!-- verified-by: examples/docs/how-to/deploy/deploy-from-python/deploy.test.ts -->
```bash
node scripts/docs/run-snippets.mjs --only deploy-from-python
```

On your control plane, `show_deployments` lists the deployment as `live` once `deploy_folder` returns.

## Limits

> [!WARNING]
> **Limits.**
> - A published `omega-client` can be older than this page; the checkout matches it.
> - Archive bytes can differ from the JavaScript bundler's; `content_sha256` matches, and keys use it.
> - Nothing is retried, including after a timeout, `Retry-After` or `wrong_region`.
> - Endpoints come only from `OMEGA_DEPLOY_REGION_ENDPOINTS`; views do not show a deployment's region.
> - Synchronous; no health or token rotation.

## If something goes wrong

- **`invalid_request` before any request.** A malformed URL, token, timeout, region or map, or a region missing from the map; the message names which.
- **`BundleError`.** A symbolic link, an empty folder, over 20,000 files or 100 MB, a `langgraph.json` that cannot be read as JSON, an ignore pattern whose range runs backwards, or a file that appears to hold a secret: move it out and name it in `secret_refs`.
- **`revision_conflict`.** Another revision went live, or the target did not serve; read again first.
- **`deployment_busy`.** Another change is running; try again shortly.
- **`wrong_region`.** That region's mapped endpoint serves another; check `error.endpoint` before mapping it.
- **`timeout` after a create.** The outcome is unknown; check `list()`, or repeat with the same inputs.

## Related

<!-- cards -->
- [Connect from Python](../../deploy/connect-from-python.md): call a deployed agent from Python.
- [Deployments API](../../deploy/deployments-api.md): the requests and answers this client sends and reads.
- [Deployments quickstart](../../deploy/quickstart.md): the same steps with `omega deploy`.
<!-- /cards -->
