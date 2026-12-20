# Connect from Python
<!-- page: type=how-to status=ready evidence=unit applies-to=sdk backed-by=sdks/python/omega_client/tests/test_client.py -->

Call a running Omega deployment from Python. It uses the [JavaScript client's](connect-to-a-deployment.md) thread, run and event-stream protocol.

## Before you start

Install the client with `pip install omega-client` on Python 3.10+ (zero third-party dependencies). On Debian/Ubuntu, install `python3-venv` and `python3-pip`, then use a venv. Contributors can install `sdks/python/omega_client` from source.

Pass the server's bearer token (not its `sha256:` digest) and keep it out of URLs and logs. The client sends it as an Authorization header per request, refuses redirects and drops cookies.

## Steps

### Connect and discover entries

<!-- include: sdks/python/omega_client/examples/connect.py#L1-L6 -->
```python
from omega_client import connect


def connect_to_deployment(url, token):
    client = connect(url, token, timeout=45)
    return client, client.entries()
```

Call `connect_to_deployment(url, token)` with the deployment URL and bearer token, then start runs with an entry ID from `entries`.

### Keep two turns on one thread

<!-- include: sdks/python/omega_client/examples/connect.py#L9-L13 -->
```python
def remember_on_thread(client, entry_id):
    thread = client.threads.create({"entryId": entry_id})
    first = client.runs.wait({"input": "remember blue"}, thread_id=thread["id"])
    second = client.runs.wait({"input": "recall color"}, thread_id=thread["id"])
    return thread, first, second, client.threads.state(thread["id"])
```

Bodies use the protocol's JSON field names; method options use snake case. `runs.wait` joins a run the server answers as `queued` or `running`. For a background run, use `runs.create`, then `runs.join(run_id)`.

### Read a stream

<!-- include: sdks/python/omega_client/examples/connect.py#L16-L24 -->
```python
def read_reply(client, entry_id):
    stream = client.runs.stream(
        {"entry": entry_id, "input": "hello"},
        stream_mode=["messages", "updates", "values"],
    )
    try:
        yield from stream
    finally:
        stream.close()
```

Iterate the generator; close it if stopping early. Parts are `StreamPart(event, data, id)` (also `{event, id, data}`) with JSON decoded. `id` is `None` for `studio.replayed` and `studio.end`. `stream.run` holds the run; `runs.join_stream(run_id, last_event_id=stream.last_event_id)` reopens it. [TypeScript](connect-to-a-deployment.md#stream-a-run) matches.

The stream reconnects with `Last-Event-ID` without creating a run. `max_reconnects` bounds drops without progress; `reconnect_delay` and `idle_timeout` default to 0.5 and 45 seconds.

<details><summary>Source</summary>

The part and its `id` (`None` when a frame has none): `sdks/python/omega_client/src/omega_client/_parts.py:6-14`. `stream.run`: `sdks/python/omega_client/src/omega_client/__init__.py:2333`. The server sends `studio.replayed` and `studio.end` without an id: `packages/studio/src/stream/run-stream.ts:44-56`. Captured from `omega runs stream` against `omega serve`, the id column reads `-` for both.

</details>

### Choose an assistant

An assistant is an entry's versioned preset. List them with `client.assistants.list(entry_id)`, or fetch one by ID before running it:

<!-- include: sdks/python/omega_client/examples/connect.py#L27-L31 -->
```python
def run_assistant(client, assistant_id, prompt):
    assistant = client.assistants.get(assistant_id)
    return client.runs.wait({
        "entry": assistant["entryId"], "preset": {"id": assistant_id}, "input": prompt,
    })
```

Manage presets with `create`, `create_version`, `activate`, `diff`, `set_default` and `delete`. `set_default` returns the entry's catalog. If the catalog read fails or omits the preset, it raises `RemoteDefaultSetError` (a `RemoteAgentError`) with `result` holding `entryId`, `presetId` and `version`. `None` clears the default; `preset` takes an optional `version`.

### Answer an interrupt

Use `client.interrupts.list(status="pending", run_id=run_id)` to find pauses that need a decision. Inspect the interrupt's supported decisions before resolving it:

<!-- include: sdks/python/omega_client/examples/connect.py#L34-L41 -->
```python
def answer_interrupt(client, interrupt_id, answer, idempotency_key):
    interrupt = client.interrupts.get(interrupt_id)
    if "answer" not in interrupt["decisions"]:
        raise ValueError("This interrupt does not accept an answer.")
    return client.interrupts.resolve(
        interrupt_id, {"decision": "answer", "answer": answer},
        background=True, idempotency_key=idempotency_key,
    )
```

Background resolution returns after recording `approve`, `reject`, `answer` or `continue`. Rejection requires a reason. Who checks an answer:

| Path | Who checks the answer? |
| --- | --- |
| Studio interrupt resolution of a [wait step](../orchestration/workflows-execution.md#answer-schema-of-a-wait-step) | Studio checks its supported JSON Schema subset; a mismatch gives 422 `invalid_answer`. `minProperties` and `maxProperties` bound object field counts; a number must exceed a finite `exclusiveMinimum`. A malformed `minProperties`, `maxProperties`, `exclusiveMinimum`, `exclusiveMaximum` or `multipleOf` refuses every answer ([1.0.0 note](../releases/1.0.0.md#corrections-to-100-notes)). |
| Direct run resume with `metadata.workflowResumes` | Studio checks the waiting key, not the answer schema. |
| LangGraph bridge interrupt | The graph validates typed answers, not Studio. |

### Call a deployment as a tool

`as_tool` creates a callable with `name`, `description`, `input_schema`, `annotations` and `execute`. It starts one background run, reads its resumable stream and returns the run's final output:

<!-- include: sdks/python/omega_client/examples/connect.py#L44-L48 -->
```python
def ask_deployed_agent(client, entry_id, prompt, run_id, call_id, cancel_event=None):
    from omega_client import as_tool

    tool = as_tool(client, name="remote_answer", description="Ask the deployed agent a question.", entry=entry_id)
    return tool.execute({"input": prompt}, run_id=run_id, call_id=call_id, cancel_event=cancel_event)
```

The default schema accepts an `input` string; customize it with `input_schema`, `to_input` and `to_output`. `assistant` and `thread_id` select a preset and conversation. `openWorld` defaults to true.

Stable `run_id` and `call_id` values scope idempotency. `args.callId` is a fallback, stripped from remote input. Missing, invalid or overly long IDs omit the key. Cancelled or failed runs can be replayed under that key; new runs need new call IDs.

Setting the optional `cancel_event` (a `threading.Event`) stops the caller and requests cancellation, including for a run that starts late; the start request is not retried. Keep Python alive for cleanup, and inspect remote state when dispatch is unknown.

After a stream failure, the tool reads the run once, within the smaller of the client timeout and ten seconds; an unreadable or active run gets one best-effort cancellation and an error containing `runId`.

### Add dataset rows

Save the upload ID, dataset name, ordered rows and batch size. Call `client.datasets.add_rows(name, rows, batch_size=2, idempotency_key=upload_id)`. Its `replayed` count identifies how many acknowledged batches reused an earlier receipt. Verify the stored rows with `client.datasets.get(name)`. A `connect` timeout does not cancel a server write; follow the [keyed replay procedure](../how-to/deploy/add-dataset-rows-in-bulk.md#reconcile-an-uncertain-write). For installation into your own project, see [Install the Python SDK](../how-to/deploy/add-dataset-rows-in-bulk.md#install-the-python-sdk).

### List and read deployments

`omega_client.deployments.DeploymentClient(base_url, token, *, timeout=30.0, region=None)` reads control-plane deployments (`list()`, `get(id)`). Use an `https` URL without credentials, query or fragment (`http` works on localhost only); failures raise `DeploymentClientError` with a `code`. For creating deployments, listing revisions, safe rollbacks and region selection, see [Deploy from Python](../how-to/deploy/deploy-from-python.md).

> **Limits:** Distributed as source, not a published Python package.

## Check that it works

Verify entry readiness, successful runs, second-turn state retention and expected stream modes. Run streams emit one `studio.end`; thread streams span runs and resumed attempts on the same server.

Loopback fixture tests verify these functions, the deployments client and parity with the JavaScript client; they do not cover native frameworks or live deployments.

## If something goes wrong

Catch `RemoteAgentError` and check `status`, `code` and `details` (`network_error` on unreachable server, `invalid_response` on bad JSON, `stream_failed` on `studio.error`). Error text masks the bearer token. A `RateLimitError` has `status == 429` and `retry_after`, the parsed number of seconds from the response's `Retry-After` header (or `None` when the header is absent or invalid).

Use `retry_after` when scheduling a retry, and add exponential backoff and jitter for repeated limits. Mutations are not replayed automatically because a timeout or disconnect can leave a write's dispatch state unknown; preserve the same `idempotency_key` when retrying a run, thread or dataset write. `runs.cancel(run_id)` requests cancellation without confirming stop.

> **Limits:** Synchronous client requiring a compatible server and positive finite timeouts. Does not deploy agents or read environment proxy credentials (use `DeploymentClient` to deploy). Cancellation is best-effort if no run ID reached the client. Integrate the callable into your Python framework.

## Related

- [Python client reference](python-client-reference.md)
- [Connect to a deployment](connect-to-a-deployment.md)
- [Trace your own Python functions](../how-to/observability/trace-your-own-python-functions.md): record spans from your own Python code with this package, without a server.
- [Deployments](index.md)
- [Record feedback on a run from code](../how-to/deploy/record-run-feedback.md)
