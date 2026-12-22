# LangGraph SDK v3 thread-stream contract

`../langgraph-sdk-v3.integration.test.ts` drives the official LangGraph SDK clients against `omega serve`'s LangGraph-wire mount
on loopback. Both clients use the v3 thread-centric protocol over SSE (`POST /threads/{id}/commands` and
`POST /threads/{id}/stream/events`) and, in the `ws-` rows, over WebSocket (a GET upgrade on `/threads/{id}/stream/events`). The graphs are the SDK conformance suite's real Python LangGraph graphs
(`../langgraph-sdk-conformance/graph.py`).

| Client | Pin | Driver |
| --- | --- | --- |
| Python `langgraph_sdk` (async) | `langgraph-sdk==0.4.14`, from `../langgraph-sdk-conformance/requirements.lock` (sha256 `d47a6755890ae537aa80613a3138680ac77f5d256a2d3953af95a96328e6964d`) | `driver.py` |
| JS `@langchain/langgraph-sdk` | `1.17.0`, from `js/package-lock.json` (integrity `sha512-m6fAzU7N5yXyG+9QY3A/92tXiT8KXj2hz2wa0XpC7h6DLg0ynNjaVHeyZPxyAd5ioEw9ylUabreSdE7HrZt5Ag==`), with `@langchain/core` 1.5.1 | [`test/langgraph-sdk-v3/driver.mjs`](../../../test/langgraph-sdk-v3/driver.mjs) (a test fixture, kept outside `src/`) |

The JS client is installed outside the workspace, so the workspace lockfile does not change:

```sh
mkdir -p /tmp/langgraph-js-sdk && cp js/package.json js/package-lock.json /tmp/langgraph-js-sdk/
(cd /tmp/langgraph-js-sdk && npm ci --ignore-scripts)
```

The Python venv is the one the SDK conformance suite uses: Python 3.12.3, installed from the bridge fixture lock
(`sdks/python/omega_bridge/fixtures/langgraph-python/requirements.lock`). That lock pins `langgraph-sdk==0.4.14` and
`langchain-protocol==0.0.21`.

Run it:

```sh
OMEGA_CLOUD_PROCESS_TESTS=1 PYTHON=<venv>/bin/python LANGGRAPH_JS_SDK_DIR=/tmp/langgraph-js-sdk \
  pnpm --filter @omega/agent-server exec vitest run src/serve/langgraph-sdk-v3.integration.test.ts
```

Each driver runs these rows. Every row must pass for both clients:

| Row | What it checks |
| --- | --- |
| `complete` | create a thread, `run.start`, stream `values` over SSE to the root `lifecycle` `completed`, final values |
| `resume-since` | the SDK's SSE transport reopened with `since`: only the events after that `seq`, with the same `seq` and `event_id` |
| `interrupt-resume` | a graph `interrupt()` arrives as `input.requested`, `input.respond` resumes it, and the run completes |
| `cancelled` | a run cancelled through `runs.cancel` ends with the root `lifecycle` `failed`, naming the cancel |
| `auth-401` | a wrong key is refused with 401 and the server's `Bearer` challenge, on the commands and on the event stream |
| `unknown-thread-404` | an unknown thread is 404 on the event stream and on `input.respond` |
| `ws-complete` | the same as `complete` over the SDK's WebSocket transport (JS: commands on the socket; Python: commands over HTTP) |
| `ws-resume-since` | a subscription with `since` replays only the later events; the socket's events equal the SSE transport's (same `seq`, `event_id`) |
| `ws-interrupt-resume` | `input.requested` over the socket, `input.respond` resumes it, the run completes |
| `ws-cancelled` | a cancelled run ends with the root `lifecycle` `failed` naming the cancel, over the socket |
| `ws-auth-401` | a wrong (or, Python, missing) key: the socket closes 4401, which the SDKs read as a non-retryable 401 |
| `ws-unknown-thread-404` | an unknown thread: the subscription closes 4404 (JS also gets `no_such_run`); `input.respond` is `no_such_run` (JS) or 404 (Python, HTTP) |
| `ws-disconnect` | the client closes its socket mid-run; the run still completes |
| `ws-backpressure` | a slow consumer (Python: a two-slot SDK queue, so the SDK stops reading the socket) still receives every event in order |

The WebSocket credential rides the handshake. `@langchain/langgraph-sdk` refuses `defaultHeaders` on its WebSocket transport,
so the JS driver passes a `webSocketFactory` that opens Node's `WebSocket` with the `x-api-key` header. `langgraph_sdk` sends
only the stream's own `headers` on the handshake, so the Python driver passes `headers={"x-api-key": key}` to
`threads.stream(..., transport="websocket")`.
