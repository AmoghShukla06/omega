"""The official langgraph_sdk (Python, async) v3 thread-stream protocol over SSE and WebSocket against omega serve's LangGraph-wire mount.

Usage: python -I -B driver.py URL KEY
Prints one line `ROWS:{name: {outcome, status, detail}}`. Each row drives the SDK's own client (`client.threads.stream`,
`thread.run.start`, `thread.values`, `thread.output`, `thread.run.respond`) or its own SSE transport
(`langgraph_sdk.stream.transport.http.ProtocolSseTransport`) with no request built by hand. The `ws-` rows use the SDK's
WebSocket transport (`transport="websocket"`, `langgraph_sdk.stream.transport.ws.ProtocolWebSocketTransport`): commands over HTTP,
events over the socket. That transport sends only the stream's own `headers` on the handshake (not the client's `x-api-key`),
so the rows pass the credential there.
"""

import asyncio
import json
import sys
import uuid

import httpx
from langgraph_sdk import get_client
from langgraph_sdk.stream.errors import is_non_retryable_stream_error
from langgraph_sdk.stream.transport.http import ProtocolSseTransport
from langgraph_sdk.stream.transport.ws import ProtocolWebSocketTransport
from websockets.exceptions import ConnectionClosed

URL, KEY = sys.argv[1], sys.argv[2]
INPUT = {"steps": ["input"], "note": ""}
ROWS: dict[str, dict] = {}


async def row(name, fn):
    try:
        detail = await asyncio.wait_for(fn(), 90)
        ROWS[name] = {"outcome": "pass", "status": None, "detail": json.dumps(detail, default=str)[:600]}
    except httpx.HTTPStatusError as error:
        ROWS[name] = {"outcome": "error", "status": error.response.status_code, "detail": error.response.text[:300]}
    except BaseException as error:  # noqa: BLE001 - every failure is a row
        ROWS[name] = {"outcome": "error", "status": None, "detail": f"{type(error).__name__}: {error}"[:600]}


def check(condition, detail):
    if not condition:
        raise AssertionError(json.dumps(detail, default=str)[:500])


def root_terminal(event):
    return event.get("method") == "lifecycle" and event["params"]["namespace"] == [] \
        and event["params"]["data"].get("event") in ("completed", "failed")


async def collect(transport, params):
    """The events of one SDK event stream up to the first root terminal lifecycle event (the stream itself stays open)."""
    handle = transport.open_event_stream(params)
    await asyncio.wait_for(handle.ready, 15)
    got = []
    try:
        async for event in handle.events:
            got.append(event)
            if root_terminal(event):
                break
    finally:
        await handle.close()
    return got


async def complete():
    client = get_client(url=URL, api_key=KEY)
    thread = await client.threads.create()
    async with client.threads.stream(thread["thread_id"], assistant_id="plain") as stream:
        started = await stream.run.start(input=INPUT)
        check(isinstance(started.get("run_id"), str), started)
        snapshots = [value async for value in stream.values]
        output = await stream.output.with_timeout(30)
    check(output["steps"] == ["input", "before", "finish"], output)
    check(any(isinstance(value, dict) and value.get("steps") == ["input", "before", "finish"] for value in snapshots), snapshots)
    STATE["complete"] = thread["thread_id"]
    return {"run_id": started["run_id"], "steps": output["steps"], "values": len(snapshots)}


async def resume_since():
    client = get_client(url=URL, api_key=KEY)
    thread = STATE.get("complete")
    check(thread is not None, "the complete row did not run")
    transport = ProtocolSseTransport(client=client.http.client, thread_id=thread)
    channels = ["lifecycle", "values", "updates"]
    full = await collect(transport, {"channels": channels, "since": 0})
    check(len(full) > 3, full)
    seqs = [event["seq"] for event in full]
    check(seqs == sorted(seqs) and len(set(seqs)) == len(seqs), seqs)
    cursor = full[1]["seq"]
    later = await collect(transport, {"channels": channels, "since": cursor})
    want = [(event["seq"], event["event_id"]) for event in full if event["seq"] > cursor]
    check([(event["seq"], event["event_id"]) for event in later] == want, {"want": want, "got": later})
    await transport.close()
    return {"replayed": len(full), "after_cursor": len(later)}


async def interrupt_resume():
    client = get_client(url=URL, api_key=KEY)
    # No thread id: the SDK mints one and the server creates the thread on run.start.
    async with client.threads.stream(assistant_id="agent", run_start_timeout=10) as stream:
        await stream.run.start(input=INPUT)
        async for _ in stream.values:
            pass
        check(stream.interrupted and len(stream.interrupts) == 1, {"interrupted": stream.interrupted, "interrupts": stream.interrupts})
        pending = stream.interrupts[0]
        check(pending["value"] == {"question": "Approve?"}, pending)
        await stream.run.respond("yes")
        output = await stream.output.with_timeout(60)
    check(output["steps"][-2:] == ["ask:yes", "finish"], output)
    return {"interrupt": pending["value"], "steps": output["steps"]}


async def cancelled():
    client = get_client(url=URL, api_key=KEY)
    thread = await client.threads.create()
    async with client.threads.stream(thread["thread_id"], assistant_id="slow") as stream:
        started = await stream.run.start(input=INPUT)
        await asyncio.sleep(0.5)
        await client.runs.cancel(thread["thread_id"], started["run_id"], wait=False, action="interrupt")
        try:
            output = await stream.output.with_timeout(30)
        except RuntimeError as error:
            check("cancel" in str(error).lower(), str(error))
            return {"error": str(error)}
    raise AssertionError(f"output resolved after the cancel: {output}")


async def auth_failure():
    bad = get_client(url=URL, api_key="not-the-deployment-key")
    async with bad.threads.stream(str(uuid.uuid4()), assistant_id="plain") as stream:
        try:
            await stream.run.start(input=INPUT)
        except httpx.HTTPStatusError as error:
            check(error.response.status_code == 401, error.response.status_code)
            check(error.response.headers.get("www-authenticate", "").startswith("Bearer "), dict(error.response.headers))
            command = error.response.status_code
        else:
            raise AssertionError("run.start answered with a wrong key")
    transport = ProtocolSseTransport(client=bad.http.client, thread_id=str(uuid.uuid4()))
    handle = transport.open_event_stream({"channels": ["lifecycle"]})
    try:
        await asyncio.wait_for(handle.ready, 15)
        raise AssertionError("the event stream opened with a wrong key")
    except httpx.HTTPStatusError as error:
        check(error.response.status_code == 401, error.response.status_code)
        events = error.response.status_code
    finally:
        await handle.close()
        await transport.close()
    return {"commands": command, "stream/events": events}


async def unknown_thread():
    client = get_client(url=URL, api_key=KEY)
    transport = ProtocolSseTransport(client=client.http.client, thread_id=str(uuid.uuid4()))
    handle = transport.open_event_stream({"channels": ["lifecycle", "values"]})
    try:
        await asyncio.wait_for(handle.ready, 15)
        raise AssertionError("an unknown thread's event stream opened")
    except httpx.HTTPStatusError as error:
        check(error.response.status_code == 404, error.response.status_code)
        events = error.response.status_code
    finally:
        await handle.close()
    try:
        await transport.send_command({"id": 1, "method": "input.respond", "params": {"namespace": [], "interrupt_id": "x", "response": "y"}})
        raise AssertionError("input.respond answered on an unknown thread")
    except httpx.HTTPStatusError as error:
        check(error.response.status_code == 404, error.response.status_code)
        command = error.response.status_code
    await transport.close()
    return {"stream/events": events, "input.respond": command}


# --- The WebSocket transport ---


def ws_transport(client, thread, key=KEY, **options):
    return ProtocolWebSocketTransport(client=client.http.client, thread_id=thread, headers={"x-api-key": key}, **options)


async def collect_ws(transport, params, delay=0.0):
    """One WebSocket event stream up to the first root terminal lifecycle event (the socket itself stays open)."""
    handle = transport.open_event_stream(params)
    await asyncio.wait_for(handle.ready, 15)
    got = []
    try:
        async for event in handle.events:
            if event.get("type") != "event":
                continue  # the subscribe command's own response (the SDK's fanout ignores it too)
            got.append(event)
            if delay:
                await asyncio.sleep(delay)
            if root_terminal(event):
                break
    finally:
        await handle.close()
    return got


async def refused_close(transport, params):
    """The close code a refused WebSocket event stream ends with (4000 + the HTTP status), and whether the SDK retries it."""
    handle = transport.open_event_stream(params)
    try:
        try:
            await asyncio.wait_for(handle.ready, 15)
        except ConnectionClosed as error:
            return error.rcvd.code if error.rcvd is not None else None, is_non_retryable_stream_error(error)
        frames = []
        async for event in handle.events:
            frames.append(event)
        error = await asyncio.wait_for(handle.done, 15)
        check(isinstance(error, ConnectionClosed), {"done": repr(error), "frames": frames})
        check(not any(frame.get("type") == "event" for frame in frames), frames)
        return error.rcvd.code if error.rcvd is not None else None, is_non_retryable_stream_error(error)
    finally:
        await handle.close()


async def ws_complete():
    client = get_client(url=URL, api_key=KEY)
    thread = await client.threads.create()
    async with client.threads.stream(thread["thread_id"], assistant_id="plain", transport="websocket", headers={"x-api-key": KEY}) as stream:
        started = await stream.run.start(input=INPUT)
        check(isinstance(started.get("run_id"), str), started)
        snapshots = [value async for value in stream.values]
        output = await stream.output.with_timeout(30)
    check(output["steps"] == ["input", "before", "finish"], output)
    check(any(isinstance(value, dict) and value.get("steps") == ["input", "before", "finish"] for value in snapshots), snapshots)
    STATE["ws-complete"] = thread["thread_id"]
    return {"run_id": started["run_id"], "steps": output["steps"], "values": len(snapshots)}


async def ws_resume_since():
    client = get_client(url=URL, api_key=KEY)
    thread = STATE.get("ws-complete")
    check(thread is not None, "the ws-complete row did not run")
    transport = ws_transport(client, thread)
    channels = ["lifecycle", "values", "updates"]
    full = await collect_ws(transport, {"channels": channels, "since": 0})
    check(len(full) > 3, full)
    seqs = [event["seq"] for event in full]
    check(seqs == sorted(seqs) and len(set(seqs)) == len(seqs), seqs)
    sse = ProtocolSseTransport(client=client.http.client, thread_id=thread)
    reference = await collect(sse, {"channels": channels, "since": 0})
    await sse.close()
    check([(e["seq"], e["event_id"]) for e in full] == [(e["seq"], e["event_id"]) for e in reference], {"ws": len(full), "sse": len(reference)})
    cursor = full[1]["seq"]
    later = await collect_ws(transport, {"channels": channels, "since": cursor})
    want = [(event["seq"], event["event_id"]) for event in full if event["seq"] > cursor]
    check([(event["seq"], event["event_id"]) for event in later] == want, {"want": want, "got": later})
    await transport.close()
    return {"replayed": len(full), "after_cursor": len(later)}


async def ws_interrupt_resume():
    client = get_client(url=URL, api_key=KEY)
    async with client.threads.stream(assistant_id="agent", run_start_timeout=10, transport="websocket", headers={"x-api-key": KEY}) as stream:
        await stream.run.start(input=INPUT)
        async for _ in stream.values:
            pass
        check(stream.interrupted and len(stream.interrupts) == 1, {"interrupted": stream.interrupted, "interrupts": stream.interrupts})
        pending = stream.interrupts[0]
        check(pending["value"] == {"question": "Approve?"}, pending)
        await stream.run.respond("yes")
        output = await stream.output.with_timeout(60)
    check(output["steps"][-2:] == ["ask:yes", "finish"], output)
    return {"interrupt": pending["value"], "steps": output["steps"]}


async def ws_cancelled():
    client = get_client(url=URL, api_key=KEY)
    thread = await client.threads.create()
    async with client.threads.stream(thread["thread_id"], assistant_id="slow", transport="websocket", headers={"x-api-key": KEY}) as stream:
        started = await stream.run.start(input=INPUT)
        await asyncio.sleep(0.5)
        await client.runs.cancel(thread["thread_id"], started["run_id"], wait=False, action="interrupt")
        try:
            output = await stream.output.with_timeout(30)
        except RuntimeError as error:
            check("cancel" in str(error).lower(), str(error))
            return {"error": str(error)}
    raise AssertionError(f"output resolved after the cancel: {output}")


async def ws_auth_failure():
    bad = get_client(url=URL, api_key="not-the-deployment-key")
    code, final = await refused_close(ws_transport(bad, str(uuid.uuid4()), key="not-the-deployment-key"), {"channels": ["lifecycle"]})
    check(code == 4401 and final, {"code": code, "non_retryable": final})
    missing = ProtocolWebSocketTransport(client=bad.http.client, thread_id=str(uuid.uuid4()))
    code_missing, final_missing = await refused_close(missing, {"channels": ["lifecycle"]})
    check(code_missing == 4401 and final_missing, {"code": code_missing, "non_retryable": final_missing})
    return {"wrong key": code, "no key": code_missing}


async def ws_unknown_thread():
    client = get_client(url=URL, api_key=KEY)
    thread = str(uuid.uuid4())
    transport = ws_transport(client, thread)
    code, final = await refused_close(transport, {"channels": ["lifecycle", "values"]})
    check(code == 4404 and final, {"code": code, "non_retryable": final})
    try:
        await transport.send_command({"id": 1, "method": "input.respond", "params": {"namespace": [], "interrupt_id": "x", "response": "y"}})
        raise AssertionError("input.respond answered on an unknown thread")
    except httpx.HTTPStatusError as error:
        check(error.response.status_code == 404, error.response.status_code)
    await transport.close()
    return {"stream/events": code, "input.respond": 404}


async def ws_disconnect():
    client = get_client(url=URL, api_key=KEY)
    thread = await client.threads.create()
    transport = ws_transport(client, thread["thread_id"])
    handle = transport.open_event_stream({"channels": ["lifecycle"]})
    await asyncio.wait_for(handle.ready, 15)
    started = await transport.send_command({"id": 1, "method": "run.start", "params": {"assistant_id": "slow", "input": INPUT}})
    check(started.get("type") == "success", started)
    run_id = started["result"]["run_id"]
    async for event in handle.events:
        if event.get("method") == "lifecycle" and event["params"]["data"].get("event") == "started":
            break
    # The client goes away mid-run; the run is the server's and still completes.
    await handle.close()
    await transport.close()
    await client.runs.join(thread["thread_id"], run_id)
    run = await client.runs.get(thread["thread_id"], run_id)
    check(run["status"] == "success", run)
    return {"status": run["status"]}


async def drain_ws(transport, params, delay=0.0):
    """Every event one WebSocket event stream sends until it is idle for 2 s.

    The stream is read to the end (not only to the terminal event): the SDK's `close()` puts its end marker with `put_nowait`,
    which raises `QueueFull` on a bounded queue that still holds an event.
    """
    handle = transport.open_event_stream(params)
    await asyncio.wait_for(handle.ready, 15)
    got = []
    events = handle.events.__aiter__()
    try:
        while True:
            try:
                event = await asyncio.wait_for(events.__anext__(), 2)
            except (asyncio.TimeoutError, StopAsyncIteration):
                break
            if event.get("type") != "event":
                continue
            got.append(event)
            if delay:
                await asyncio.sleep(delay)
    finally:
        await handle.close()
    return got


async def ws_backpressure():
    client = get_client(url=URL, api_key=KEY)
    thread = STATE.get("ws-complete")
    check(thread is not None, "the ws-complete row did not run")
    channels = ["lifecycle", "values", "updates", "custom"]
    fast = await drain_ws(ws_transport(client, thread), {"channels": channels, "since": 0})
    check(any(root_terminal(event) for event in fast), fast)
    # A two-slot queue: the SDK stops reading the socket while the consumer sleeps, so the server sees a slow reader. (Not one:
    # with one slot the SDK's `close()` raises `QueueFull`, because its reader task puts its own end marker first.)
    slow = await drain_ws(ws_transport(client, thread, max_queue_size=2), {"channels": channels, "since": 0}, delay=0.1)
    check([e["event_id"] for e in slow] == [e["event_id"] for e in fast], {"fast": len(fast), "slow": len(slow)})
    return {"events": len(slow)}


STATE: dict[str, str] = {}


async def main():
    await row("complete", complete)
    await row("resume-since", resume_since)
    await row("interrupt-resume", interrupt_resume)
    await row("cancelled", cancelled)
    await row("auth-401", auth_failure)
    await row("unknown-thread-404", unknown_thread)
    await row("ws-complete", ws_complete)
    await row("ws-resume-since", ws_resume_since)
    await row("ws-interrupt-resume", ws_interrupt_resume)
    await row("ws-cancelled", ws_cancelled)
    await row("ws-auth-401", ws_auth_failure)
    await row("ws-unknown-thread-404", ws_unknown_thread)
    await row("ws-disconnect", ws_disconnect)
    await row("ws-backpressure", ws_backpressure)
    print("ROWS:" + json.dumps(ROWS), flush=True)


asyncio.run(main())
