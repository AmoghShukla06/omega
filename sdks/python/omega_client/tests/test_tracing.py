"""In-process tracing: traced(), trace sinks and wrap_openai write the span.custom events the TypeScript traced() writes.

Deterministic fixtures only: stand-in clients, no model and no network. The cross-language cases read the files this
module writes with the built Node packages (FileTraceSink and the omega trace commands).
"""

import argparse
import asyncio
import collections.abc
import copy
import dataclasses
import gc
import importlib
import inspect
import json
import os
import pickle
import random
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import warnings
import weakref
from pathlib import Path
from types import SimpleNamespace

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_client as helpers

ROOT = helpers.ROOT
KEY = "".join(("sk-live-", "0123456789", "abcdefghijklmnop"))


class ListSink:
    def __init__(self):
        self.events = []

    def record(self, event):
        self.events.append(event)


def span_id_of(event_id):
    h = 0x811C9DC5
    for char in event_id:
        h ^= ord(char)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return f"span_{h:08x}"


def reply(content="Order A-1042 has shipped.", model="gpt-4o-mini", prompt=18, completion=6):
    return {"model": model, "choices": [{"message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": prompt, "completion_tokens": completion}}


def chunk(text=None, usage=None):
    return SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content=text))], usage=None if usage is None else SimpleNamespace(**usage))


def sync_client(create, api_key=KEY):
    return SimpleNamespace(api_key=api_key, default_headers={"Authorization": f"Bearer {api_key}", "x-team": "alpha"},
                           chat=SimpleNamespace(completions=SimpleNamespace(create=create)))


def wait_for(condition, timeout=5.0):
    """Polls ``condition`` until it holds or ``timeout`` seconds pass: a span recorded off the caller's stack lands soon after."""
    deadline = time.monotonic() + timeout
    while not condition() and time.monotonic() < deadline:
        time.sleep(0.01)
    return condition()


def scratch_value(prefix="", length=32):
    """A random alphanumeric value made for this run, with a digit in it, so no real credential is used."""
    alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
    body = "".join(random.SystemRandom().choice(alphabet) for _ in range(length - 1))
    return prefix + body[: length // 2] + str(random.SystemRandom().randrange(10)) + body[length // 2:]


class PlainClient:
    """A picklable client at module level: chat.completions.create answers a fixed reply."""

    label = "plain"

    class _Completions:
        def create(self, **body):
            return reply()

    def __init__(self):
        self.api_key = "".join(("plain-", "key-", "0123456789"))
        self.chat = SimpleNamespace(completions=PlainClient._Completions())


class Ticket:
    """A plain awaitable with fields, at module level so it can be copied and pickled."""

    def __init__(self, number=7):
        self.number = number

    def __await__(self):
        if False:
            yield
        return self.number


class SelfIterating:
    """A provider stream that is its own iterator, as many SDK streams are."""

    def __init__(self, items):
        self.items = list(items)

    def __iter__(self):
        return self

    def __next__(self):
        if not self.items:
            raise StopIteration
        return self.items.pop(0)


class IterableOnly:
    """A provider stream that can be iterated but is not an iterator and is not a context manager."""

    def __init__(self, items):
        self.items = list(items)

    def __iter__(self):
        return iter(list(self.items))


class TracingCase(unittest.TestCase):
    def setUp(self):
        self.t = importlib.import_module("omega_client.tracing")
        self.sink = ListSink()
        self.addCleanup(self.t.set_trace_sink, None)

    def settle(self):
        """Waits for the spans recorded off the caller's stack (an abandoned generator or stream) to land."""
        self.assertTrue(self.t._wait_deferred(10))

    def data(self, index=-1):
        return self.sink.events[index]["data"]

    def by_name(self):
        return {event["data"]["name"]: event["data"] for event in self.sink.events}


class TracedSync(TracingCase):
    def test_no_sink_calls_the_function_as_it_is(self):
        seen = []
        wrapped = self.t.traced(lambda *a, **k: seen.append((a, k)) or "result")
        self.assertEqual(wrapped(1, x=2), "result")
        self.assertEqual(seen, [((1,), {"x": 2})])
        self.assertEqual(self.sink.events, [])

    def test_a_call_records_one_span_custom_event(self):
        @self.t.traced
        def answer(question, limit=3):
            return f"answer to {question}"

        self.t.set_trace_sink(self.sink)
        self.assertEqual(answer("Where?", limit=5), "answer to Where?")
        self.assertEqual(len(self.sink.events), 1)
        event = self.sink.events[0]
        self.assertEqual(list(event), ["id", "traceId", "runId", "kind", "timestamp", "data"])
        self.assertTrue(re.fullmatch(r"evt_[0-9a-f-]{36}", event["id"]))
        self.assertTrue(re.fullmatch(r"trace_[0-9a-f-]{36}", event["traceId"]))
        self.assertEqual((event["runId"], event["kind"]), (event["traceId"], "span.custom"))
        data = event["data"]
        self.assertEqual(event["timestamp"], data["endTime"])
        self.assertEqual((data["name"], data["status"]), ("answer", "OK"))
        self.assertEqual(data["spanId"], span_id_of(event["id"]))
        self.assertNotIn("parentSpanId", data)
        self.assertRegex(data["startTime"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertRegex(data["endTime"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertLessEqual(data["startTime"], data["endTime"])
        self.assertGreaterEqual(data["durationMs"], 0)
        self.assertEqual(data["attributes"], {"omega.span.kind": "chain", "input": {"question": "Where?", "limit": 5},
                                              "output": "answer to Where?"})

    def test_the_event_round_trips_through_json(self):
        self.t.set_trace_sink(self.sink)
        self.t.traced(lambda value: {"seen": [value, None, True, 1.5]}, name="round")({"a": 1})
        event = self.sink.events[0]
        self.assertEqual(json.loads(json.dumps(event)), event)

    def test_name_kind_metadata_and_capture_options(self):
        self.t.set_trace_sink(self.sink)
        plain = self.t.traced(lambda secret_value: "done", name="named", kind="tool", metadata={"team": "a", "api_key": "k-1"},
                              capture_input=False, capture_output=False)
        plain("x")
        self.assertEqual(self.data()["name"], "named")
        self.assertEqual(self.data()["attributes"], {"omega.span.kind": "tool", "metadata": {"team": "a", "api_key": "[redacted]"}})

    def test_decorator_forms(self):
        self.t.set_trace_sink(self.sink)

        @self.t.traced()
        def empty():
            return 1

        @self.t.traced(name="two", kind="retriever")
        def second():
            return 2

        def third():
            return 3

        empty(), second(), self.t.traced(third, name="three")(), self.t.traced(third)()
        self.assertEqual([e["data"]["name"] for e in self.sink.events], ["empty", "two", "three", "third"])
        self.assertEqual(self.sink.events[1]["data"]["attributes"]["omega.span.kind"], "retriever")

    def test_the_wrapper_keeps_the_functions_identity(self):
        def original(a: int, b: str = "x") -> str:
            """Docs."""
            return b * a

        wrapped = self.t.traced(original)
        self.assertEqual((wrapped.__name__, wrapped.__doc__, wrapped.__wrapped__), ("original", "Docs.", original))
        import inspect
        self.assertEqual(str(inspect.signature(wrapped)), "(a: int, b: str = 'x') -> str")

    def test_a_generator_without_a_sink_delegates_its_protocol(self):
        from unittest.mock import patch

        def source(closed):
            try:
                sent = yield "first"
                try:
                    yield sent
                except LookupError:
                    yield "thrown"
                return "return value"
            finally:
                closed.append(True)

        def observe(make):
            closed = []
            generator = make(closed)
            start = next(generator)
            sent = generator.send(12)
            thrown = generator.throw(LookupError())
            with self.assertRaises(StopIteration) as done:
                next(generator)
            second = make(closed)
            next(second)
            second.close()
            return start, sent, thrown, done.exception.value, closed

        self.t.set_trace_sink(None)
        wrapped = self.t.traced(source)
        self.assertTrue(inspect.isgeneratorfunction(wrapped))
        with patch.object(self.t, "_now_ms", side_effect=AssertionError("read tracing clock")):
            self.assertEqual(observe(wrapped), observe(source))
        self.assertEqual(self.sink.events, [])

    def test_an_async_generator_without_a_sink_does_not_retain_yielded_values(self):
        from unittest.mock import patch

        class Value:
            pass

        async def source():
            try:
                sent = yield Value()
                try:
                    yield sent
                except LookupError:
                    yield "thrown"
            finally:
                closed.append(True)

        async def observe(make):
            generator = make()
            try:
                item = await generator.__anext__()
                ref = weakref.ref(item)
                del item
                self.assertEqual(await generator.asend("sent"), "sent")
                self.assertEqual(await generator.athrow(LookupError()), "thrown")
                gc.collect()
                return ref() is None
            finally:
                await generator.aclose()

        self.t.set_trace_sink(None)
        closed = []
        wrapped = self.t.traced(source)
        self.assertTrue(inspect.isasyncgenfunction(wrapped))
        with patch.object(self.t, "_now_ms", side_effect=AssertionError("read tracing clock")):
            self.assertTrue(asyncio.run(observe(source)))
            self.assertTrue(asyncio.run(observe(wrapped)), "a yielded item was retained past its step")
        self.assertEqual(closed, [True, True])
        self.assertEqual(self.sink.events, [])

    def test_a_call_without_a_sink_adds_one_traceback_frame(self):
        error = ValueError("raised by target")

        def source():
            raise error

        def frames(call):
            try:
                call()
            except ValueError as caught:
                self.assertIs(caught, error)
                frames = []
                cursor = caught.__traceback__
                while cursor is not None:
                    frames.append(cursor.tb_frame.f_code)
                    cursor = cursor.tb_next
                error.__traceback__ = None
                return frames
            self.fail("target did not raise")

        self.t.set_trace_sink(None)
        expected = frames(source)
        wrapped = self.t.traced(source)
        self.assertEqual(frames(wrapped), [*expected[:-1], wrapped.__code__, expected[-1]])

    def test_disabled_generator_output_does_not_keep_yielded_values(self):
        class Value:
            pass

        self.t.set_trace_sink(self.sink)

        @self.t.traced(capture_output=False)
        def sync_source():
            yield Value()
            yield "second"

        @self.t.traced(capture_output=False)
        async def async_source():
            yield Value()
            yield "second"

        source = sync_source()
        item = next(source)
        ref = weakref.ref(item)
        del item
        self.assertEqual(next(source), "second")
        gc.collect()
        self.assertIsNone(ref(), "sync generator retained a yielded value")
        with self.assertRaises(StopIteration):
            next(source)

        async def run():
            source = async_source()
            item = await source.__anext__()
            ref = weakref.ref(item)
            del item
            self.assertEqual(await source.__anext__(), "second")
            gc.collect()
            self.assertIsNone(ref(), "async generator retained a yielded value")
            with self.assertRaises(StopAsyncIteration):
                await source.__anext__()

        asyncio.run(run())
        self.assertEqual(len(self.sink.events), 2)
        for event in self.sink.events:
            self.assertNotIn("output", event["data"]["attributes"])

    def test_a_traced_generator_function_stays_one_and_its_span_covers_the_iteration(self):
        @self.t.traced
        def leaf():
            return "leaf"

        @self.t.traced(name="numbers")
        def numbers(limit):
            for n in range(limit):
                yield n
            leaf()
            return "done"

        self.assertTrue(inspect.isgeneratorfunction(numbers))
        self.t.set_trace_sink(self.sink)
        self.assertEqual(list(numbers(3)), [0, 1, 2])
        child, parent = (e["data"] for e in self.sink.events)
        self.assertEqual((parent["name"], parent["status"], parent["attributes"]["output"]), ("numbers", "OK", [0, 1, 2]))
        self.assertEqual(child["parentSpanId"], parent["spanId"])
        stopped = numbers(5)
        self.assertEqual(next(stopped), 0)
        stopped.close()
        self.settle()
        self.assertEqual((self.data()["status"], self.data()["attributes"].get("omega.stream.abandoned")), ("ERROR", True))

    def test_generator_throw_delivers_generator_exit_and_records_yields(self):
        def source(recover=True):
            try:
                yield "first"
            except GeneratorExit:
                if recover:
                    yield "recovered"
            return "done"

        def throw(make):
            gen = make()
            self.assertEqual(next(gen), "first")
            try:
                result = gen.throw(GeneratorExit())
            except RuntimeError as error:
                self.fail(f"throw raised {error!r} instead of yielding")
            self.assertTrue(self.t._wait_deferred(10))
            self.assertEqual(self.sink.events, [])
            with self.assertRaises(StopIteration) as ended:
                next(gen)
            return result, ended.exception.value

        self.t.set_trace_sink(self.sink)
        wrapped = self.t.traced(source)
        expected = throw(source)
        self.assertEqual(expected, ("recovered", "done"))
        self.assertEqual(throw(wrapped), expected)
        self.assertEqual((self.data()["status"], self.data()["attributes"]["output"]), ("OK", ["first", "recovered"]))
        self.assertNotIn("omega.stream.abandoned", self.data()["attributes"])

        def close(make, recover):
            gen = make(recover)
            self.assertEqual(next(gen), "first")
            if not recover:
                return gen.close()
            with self.assertRaises(RuntimeError) as failed:
                gen.close()
            with self.assertRaises(StopIteration) as ended:
                next(gen)
            return type(failed.exception), str(failed.exception), ended.exception.value

        self.assertEqual(close(wrapped, False), close(source, False))
        self.assertTrue(self.t._wait_deferred(10))
        self.assertEqual((self.data()["status"], self.data()["attributes"].get("omega.stream.abandoned")), ("ERROR", True))
        self.assertEqual(close(wrapped, True), close(source, True))

    def test_a_traced_async_generator_function_stays_one_and_its_span_covers_the_iteration(self):
        @self.t.traced(name="ticks")
        async def ticks(limit):
            for n in range(limit):
                await asyncio.sleep(0)
                yield n

        self.assertTrue(inspect.isasyncgenfunction(ticks))
        self.t.set_trace_sink(self.sink)

        async def main():
            return [n async for n in ticks(3)]

        self.assertEqual(asyncio.run(main()), [0, 1, 2])
        self.assertEqual((self.data()["name"], self.data()["status"], self.data()["attributes"]["output"]), ("ticks", "OK", [0, 1, 2]))

    def test_a_name_that_is_not_text_is_refused_when_wrapping(self):
        with self.assertRaises(TypeError):
            self.t.traced(lambda: 1, name=42)
        with self.assertRaises(TypeError):
            self.t.wrap_openai(sync_client(lambda **body: reply()), name=b"chat")

    def test_a_bad_kind_or_option_is_refused_when_wrapping(self):
        with self.assertRaises(ValueError):
            self.t.traced(lambda: 1, kind="llm2")
        with self.assertRaises(TypeError):
            self.t.traced("not callable")

    def test_spans_nest_through_calls_and_a_child_is_recorded_first(self):
        @self.t.traced
        def leaf():
            return "leaf"

        @self.t.traced
        def middle():
            return leaf()

        @self.t.traced
        def root():
            middle()
            return leaf()

        self.t.set_trace_sink(self.sink)
        root()
        root()
        names = [e["data"]["name"] for e in self.sink.events]
        self.assertEqual(names, ["leaf", "middle", "leaf", "root", "leaf", "middle", "leaf", "root"])
        first, second = self.sink.events[:4], self.sink.events[4:]
        self.assertEqual(len({e["traceId"] for e in first}), 1)
        self.assertNotEqual(first[0]["traceId"], second[0]["traceId"])
        leaf1, middle1, leaf2, root1 = (e["data"] for e in first)
        self.assertEqual((leaf1["parentSpanId"], middle1["parentSpanId"], leaf2["parentSpanId"]), (middle1["spanId"], root1["spanId"], root1["spanId"]))
        self.assertNotIn("parentSpanId", root1)

    def test_an_error_is_recorded_and_rethrown_as_it_is(self):
        class Refused(Exception):
            status_code = 429

        error = Refused("slow down")

        @self.t.traced
        def fail(value):
            raise error

        self.t.set_trace_sink(self.sink)
        with self.assertRaises(Refused) as caught:
            fail(1)
        self.assertIs(caught.exception, error)
        data = self.data()
        self.assertEqual(data["status"], "ERROR")
        self.assertEqual(data["attributes"], {"omega.span.kind": "chain", "input": {"value": 1}, "error.type": "Refused",
                                              "http.response.status_code": 429})

    def test_base_exceptions_pass_through_with_an_error_span(self):
        self.t.set_trace_sink(self.sink)

        @self.t.traced
        def stop():
            raise KeyboardInterrupt()

        with self.assertRaises(KeyboardInterrupt):
            stop()
        self.assertEqual(self.data()["status"], "ERROR")

    def test_a_throwing_sink_cannot_change_a_result_or_an_error(self):
        class Broken:
            def record(self, event):
                raise RuntimeError("sink down")

        self.t.set_trace_sink(Broken())
        ok = self.t.traced(lambda: "fine")
        self.assertEqual(ok(), "fine")
        error = ValueError("own")

        def raising():
            raise error

        with self.assertRaises(ValueError) as caught:
            self.t.traced(raising)()
        self.assertIs(caught.exception, error)

    def test_a_sink_with_an_async_record_receives_the_event_without_a_running_loop(self):
        got = []

        class Late:
            async def record(self, event):
                got.append(event["data"]["name"])

        self.t.set_trace_sink(Late())
        self.t.traced(lambda: 1, name="plain")()
        worker = threading.Thread(target=self.t.traced(lambda: 1, name="thread"))
        worker.start()
        worker.join()
        self.assertEqual(sorted(got), ["plain", "thread"])

    def test_an_async_sink_called_from_sync_code_leaves_the_threads_event_loop_as_it_was(self):
        got, seen = [], {}

        class Late:
            async def record(self, event):
                got.append(event["data"]["name"])

        def with_a_loop_set():
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            try:
                self.t.traced(lambda: 1, name="set")()
                seen["set"] = asyncio.get_event_loop() is loop
            except RuntimeError as error:
                seen["set"] = str(error)
            finally:
                asyncio.set_event_loop(None)
                loop.close()

        def with_no_loop():
            self.t.traced(lambda: 1, name="unset")()
            try:
                asyncio.get_event_loop()
                seen["unset"] = "a loop was left set"
            except RuntimeError:
                seen["unset"] = True

        self.t.set_trace_sink(Late())
        for target in (with_a_loop_set, with_no_loop):
            worker = threading.Thread(target=target)
            worker.start()
            worker.join()
        self.assertEqual(seen, {"set": True, "unset": True})
        self.assertEqual(got, ["set", "unset"])

    def test_a_sink_returning_a_coroutine_changes_nothing(self):
        class Slow:
            async def record(self, event):
                raise RuntimeError("late")

        self.t.set_trace_sink(Slow())
        with warnings.catch_warnings():
            warnings.simplefilter("error")
            self.assertEqual(self.t.traced(lambda: 6)(), 6)
            gc.collect()

    def test_reentering_the_same_sink_keeps_the_parent_span(self):
        other = ListSink()

        @self.t.traced
        def child():
            pass

        @self.t.traced
        def parent():
            with self.t.trace_sink(self.sink):
                child()
            with self.t.trace_sink(other):
                child()
            child()

        self.t.set_trace_sink(self.sink)
        parent()
        outer = self.sink.events[-1]
        for event in self.sink.events[:2]:
            self.assertEqual(event["traceId"], outer["traceId"])
            self.assertEqual(event["data"].get("parentSpanId"), outer["data"]["spanId"])
        self.assertNotEqual(other.events[0]["traceId"], outer["traceId"])
        self.assertNotIn("parentSpanId", other.events[0]["data"])

    def test_trace_sink_scopes_a_sink_and_wins_over_the_program_sink(self):
        outer, inner = ListSink(), ListSink()
        self.t.set_trace_sink(outer)
        wrapped = self.t.traced(lambda: 1, name="x")
        with self.t.trace_sink(inner):
            wrapped()
        wrapped()
        self.assertEqual((len(inner.events), len(outer.events)), (1, 1))
        self.t.set_trace_sink(None)
        wrapped()
        self.assertEqual((len(inner.events), len(outer.events)), (1, 1))

    def test_trace_sink_without_a_program_sink_and_when_it_raises(self):
        wrapped = self.t.traced(lambda: 1, name="x")
        with self.assertRaises(RuntimeError):
            with self.t.trace_sink(self.sink):
                wrapped()
                raise RuntimeError("body")
        wrapped()
        self.assertEqual(len(self.sink.events), 1)

    def test_a_non_sink_is_refused_by_the_setters(self):
        with self.assertRaises(TypeError):
            self.t.set_trace_sink("spans.json")
        with self.assertRaises(TypeError):
            with self.t.trace_sink(None):
                pass

    def test_a_sync_function_returning_a_coroutine_is_recorded_when_it_finishes(self):
        async def work(value):
            await asyncio.sleep(0)
            return value * 2

        wrapped = self.t.traced(lambda value: work(value), name="outer")
        self.t.set_trace_sink(self.sink)
        self.assertEqual(asyncio.run(wrapped(4)), 8)
        self.assertEqual(self.data()["attributes"]["output"], 8)

    def test_generators_without_a_sink_receive_the_thrown_generator_exit(self):
        def source(seen, recover):
            try:
                yield "first"
            except GeneratorExit as error:
                seen.append(error)
                if recover:
                    yield "recovered"
            return "done"

        async def async_source(seen, recover):
            try:
                yield "first"
            except GeneratorExit as error:
                seen.append(error)
                if recover:
                    yield "recovered"

        def observe(make, args, recover):
            seen = []
            error = GeneratorExit(*args)
            generator = make(seen, recover)
            self.assertEqual(next(generator), "first")
            try:
                thrown = generator.throw(error)
            except (GeneratorExit, StopIteration, RuntimeError) as caught:
                thrown = type(caught), caught.args
            with self.assertRaises(StopIteration) as ended:
                next(generator)
            return thrown, seen == [error], ended.exception.value, generator.close()

        async def observe_async(make, args, recover):
            seen = []
            error = GeneratorExit(*args)
            generator = make(seen, recover)
            self.assertEqual(await generator.__anext__(), "first")
            try:
                thrown = await generator.athrow(error)
            except StopAsyncIteration:
                thrown = StopAsyncIteration
            with self.assertRaises(StopAsyncIteration):
                await generator.__anext__()
            return thrown, seen == [error], await generator.aclose()

        self.t.set_trace_sink(None)
        wrapped, async_wrapped = self.t.traced(source), self.t.traced(async_source)
        for args in ((), ("message",)):
            for recover in (True, False):
                with self.subTest(args=args, recover=recover, asynchronous=True):
                    self.assertEqual(asyncio.run(observe_async(async_wrapped, args, recover)),
                                     asyncio.run(observe_async(async_source, args, recover)))
                with self.subTest(args=args, recover=recover, asynchronous=False):
                    self.assertEqual(observe(wrapped, args, recover), observe(source, args, recover))
        self.assertEqual(self.sink.events, [])

    def test_a_generator_error_has_one_tracing_frame_for_each_step(self):
        import traceback

        def raise_error(error, cause):
            raise error from cause

        def source(operation, error, cause, context, seen):
            try:
                if operation != "next":
                    yield "ready"
                raise context
            except LookupError:
                try:
                    raise_error(error, cause)
                except ValueError as caught:
                    seen.append(caught.__traceback__)
                    raise

        self.t.set_trace_sink(self.sink)
        wrapped = self.t.traced(source)
        for operation in ("next", "send", "throw"):
            with self.subTest(operation=operation):
                error = ValueError("raised by generator")
                cause = TypeError("cause")
                context = LookupError("context")
                seen = []
                generator = wrapped(operation, error, cause, context, seen)
                if operation != "next":
                    self.assertEqual(next(generator), "ready")
                try:
                    if operation == "send":
                        generator.send("resume")
                    elif operation == "throw":
                        generator.throw(context)
                    else:
                        next(generator)
                except ValueError as caught:
                    self.assertIs(caught, error)
                    self.assertIs(caught.__cause__, cause)
                    self.assertIs(caught.__context__, context)
                    cursor = caught.__traceback__
                    frames = [frame.name for frame in traceback.extract_tb(cursor)
                              if Path(frame.filename).name == "tracing.py"]
                    self.assertEqual(len(frames), 1, frames)
                    self.assertIs(cursor.tb_next.tb_next, seen[0])
                else:
                    self.fail("generator did not raise")
                self.assertEqual(self.data()["status"], "ERROR")

    def test_a_generator_reraising_the_thrown_error_keeps_its_original_frames(self):
        import traceback

        def source(seen):
            try:
                yield "ready"
            except ValueError as caught:
                seen.append(caught.__traceback__)
                raise

        self.t.set_trace_sink(self.sink)
        try:
            raise ValueError("thrown by caller")
        except ValueError as caught:
            error = caught
        original = error.__traceback__
        seen = []
        generator = self.t.traced(source)(seen)
        self.assertEqual(next(generator), "ready")
        try:
            generator.throw(error)
        except ValueError as caught:
            self.assertIs(caught, error)
            cursor = caught.__traceback__
            frames = [frame.name for frame in traceback.extract_tb(cursor)
                      if Path(frame.filename).name == "tracing.py"]
            self.assertEqual(len(frames), 1, frames)
            self.assertIs(cursor.tb_next.tb_next, seen[0])
            self.assertIs(seen[0].tb_next, original)
        else:
            self.fail("generator did not raise")
        self.assertEqual(self.data()["status"], "ERROR")


    def test_a_traced_generator_function_pickles_and_copies_by_name(self):
        import types
        module = types.ModuleType("traced_generators_by_name")
        sys.modules[module.__name__] = module
        self.addCleanup(sys.modules.pop, module.__name__, None)
        exec("def numbers(count):\n    yield from range(count)\n", module.__dict__)
        module.numbers = self.t.traced(module.numbers)
        for made in (copy.copy(module.numbers), copy.deepcopy(module.numbers), pickle.loads(pickle.dumps(module.numbers))):
            self.assertIs(made, module.numbers)
        self.assertEqual(list(module.numbers(3)), [0, 1, 2])
        self.assertTrue(repr(module.numbers).startswith("<function numbers at "))

class TracedAsync(TracingCase):
    def assert_one_tracing_frame(self, error):
        frames = []
        cursor = error.__traceback__
        while cursor is not None:
            code = cursor.tb_frame.f_code
            if Path(code.co_filename).name == "tracing.py":
                frames.append(code.co_name)
            cursor = cursor.tb_next
        self.assertEqual(len(frames), 1, frames)

    def test_a_coroutine_error_has_one_tracing_frame(self):
        error = ValueError("raised by coroutine")

        @self.t.traced
        async def source():
            raise error

        async def main():
            try:
                await source()
            except ValueError as caught:
                self.assertIs(caught, error)
                self.assert_one_tracing_frame(caught)
            else:
                self.fail("coroutine did not raise")

        self.t.set_trace_sink(self.sink)
        asyncio.run(main())
        self.assertEqual(self.data()["status"], "ERROR")

    def test_task_cancellation_has_one_tracing_frame(self):
        async def main():
            started = asyncio.Event()

            @self.t.traced
            async def source():
                started.set()
                await asyncio.sleep(10)

            task = asyncio.create_task(source())
            await started.wait()
            task.cancel()
            try:
                await task
            except asyncio.CancelledError as caught:
                self.assert_one_tracing_frame(caught)
            else:
                self.fail("task did not raise cancellation")

        self.t.set_trace_sink(self.sink)
        asyncio.run(main())
        self.assertEqual(self.data()["attributes"]["error.type"], "CancelledError")

    def test_an_async_generator_error_has_one_tracing_frame(self):
        error = ValueError("raised by generator")
        first = object()

        @self.t.traced
        async def source():
            yield first
            await asyncio.sleep(0)
            raise error

        async def main():
            items = []
            try:
                async for item in source():
                    items.append(item)
            except ValueError as caught:
                self.assertEqual(len(items), 1)
                self.assertIs(items[0], first)
                self.assertIs(caught, error)
                self.assert_one_tracing_frame(caught)
            else:
                self.fail("generator did not raise")

        self.t.set_trace_sink(self.sink)
        asyncio.run(main())
        self.assertEqual(self.data()["status"], "ERROR")

    def test_async_generator_athrow_delivers_generator_exit_and_records_yields(self):
        async def source(recover=True):
            try:
                yield "first"
            except GeneratorExit:
                if recover:
                    yield "recovered"

        async def throw(make):
            gen = make()
            self.assertEqual(await gen.__anext__(), "first")
            try:
                result = await gen.athrow(GeneratorExit())
            except RuntimeError as error:
                self.fail(f"athrow raised {error!r} instead of yielding")
            self.assertTrue(self.t._wait_deferred(10))
            self.assertEqual(self.sink.events, [])
            with self.assertRaises(StopAsyncIteration):
                await gen.__anext__()
            return result

        async def close(make):
            gen = make(False)
            self.assertEqual(await gen.__anext__(), "first")
            return await gen.aclose()

        self.t.set_trace_sink(self.sink)
        wrapped = self.t.traced(source)
        expected = asyncio.run(throw(source))
        self.assertEqual(expected, "recovered")
        self.assertEqual(asyncio.run(throw(wrapped)), expected)
        self.assertEqual((self.data()["status"], self.data()["attributes"]["output"]), ("OK", ["first", "recovered"]))
        self.assertNotIn("omega.stream.abandoned", self.data()["attributes"])
        self.assertEqual(asyncio.run(close(wrapped)), asyncio.run(close(source)))
        self.assertTrue(self.t._wait_deferred(10))
        self.assertEqual((self.data()["status"], self.data()["attributes"].get("omega.stream.abandoned")), ("ERROR", True))

        def rejected_close(make):
            # Step these awaitables directly so an event loop does not finalize the suspended generator.
            gen = make()
            with self.assertRaises(StopIteration) as started:
                gen.__anext__().send(None)
            self.assertEqual(started.exception.value, "first")
            with self.assertRaises(RuntimeError) as failed:
                gen.aclose().send(None)
            return type(failed.exception), str(failed.exception)

        self.assertEqual(rejected_close(wrapped), rejected_close(source))

    def test_with_no_sink_a_throw_reaches_a_delegate_with_the_arguments_the_caller_gave(self):
        class Delegate:
            def __iter__(self):
                return self

            def __next__(self):
                return "waiting"

            def throw(self, kind, *rest):
                return "class" if isinstance(kind, type) else "instance"

        def source():
            yield from Delegate()

        def thrown(make):
            gen = make()
            next(gen)
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", DeprecationWarning)
                return gen.throw(ValueError)

        self.t.set_trace_sink(None)
        self.assertEqual(thrown(self.t.traced(source)), thrown(source))

    def test_a_traced_generator_that_answers_a_close_with_a_yield_records_one_span_when_collected(self):
        def source():
            while True:
                try:
                    yield "item"
                except GeneratorExit:
                    pass

        async def asource():
            while True:
                try:
                    yield "item"
                except GeneratorExit:
                    pass

        unraisable = []
        previous, sys.unraisablehook = sys.unraisablehook, lambda report: unraisable.append(report.exc_type)
        self.addCleanup(setattr, sys, "unraisablehook", previous)
        self.t.set_trace_sink(self.sink)
        gen = self.t.traced(source)()
        self.assertEqual(next(gen), "item")
        agen = self.t.traced(asource)()
        with self.assertRaises(StopIteration):
            agen.__anext__().send(None)
        del gen, agen
        gc.collect()
        self.settle()
        self.assertEqual([(e["data"]["status"], e["data"]["attributes"].get("omega.stream.abandoned")) for e in self.sink.events],
                         [("ERROR", True), ("ERROR", True)])
        self.assertEqual(set(unraisable), {RuntimeError})

    def test_a_generator_exit_with_a_message_is_thrown_in_and_a_normal_end_records_an_ok_span(self):
        def source():
            try:
                yield "first"
            except GeneratorExit:
                return "normal exit"

        self.t.set_trace_sink(self.sink)
        gen = self.t.traced(source)()
        self.assertEqual(next(gen), "first")
        with self.assertRaises(StopIteration) as stop:
            gen.throw(GeneratorExit("explicit"))
        self.assertEqual(stop.exception.value, "normal exit")
        self.settle()
        self.assertEqual((self.data()["status"], self.data()["attributes"]["output"]), ("OK", ["first"]))

    def test_an_error_while_an_async_generator_closes_has_one_tracing_frame(self):
        async def source():
            try:
                yield "first"
            finally:
                await asyncio.sleep(0)
                raise ValueError("cleanup failed")

        async def main():
            gen = self.t.traced(source)()
            self.assertEqual(await gen.__anext__(), "first")
            try:
                await gen.aclose()
            except ValueError as caught:
                return caught
            self.fail("aclose did not raise")

        self.t.set_trace_sink(self.sink)
        error = asyncio.run(main())
        frames = []
        cursor = error.__traceback__
        while cursor is not None:
            if Path(cursor.tb_frame.f_code.co_filename).name == "tracing.py":
                frames.append(cursor.tb_frame.f_code.co_name)
            cursor = cursor.tb_next
        self.assertEqual(len(frames), 1, frames)

    def test_an_async_function_nests_across_awaits_and_gather(self):
        @self.t.traced
        async def leaf(n):
            await asyncio.sleep(0.01 * (3 - n))
            return n

        @self.t.traced
        async def branch(n):
            return await leaf(n)

        @self.t.traced
        async def root():
            return await asyncio.gather(branch(1), branch(2))

        self.t.set_trace_sink(self.sink)
        self.assertEqual(asyncio.run(root()), [1, 2])
        spans = {e["data"]["spanId"]: e["data"] for e in self.sink.events}
        self.assertEqual(len(self.sink.events), 5)
        self.assertEqual(len({e["traceId"] for e in self.sink.events}), 1)
        for span in spans.values():
            if span["name"] == "leaf":
                self.assertEqual(spans[span["parentSpanId"]]["name"], "branch")
            if span["name"] == "branch":
                self.assertEqual(spans[span["parentSpanId"]]["name"], "root")
        self.assertEqual(self.by_name()["root"]["attributes"]["output"], [1, 2])

    def test_concurrent_top_level_tasks_get_their_own_traces(self):
        @self.t.traced
        async def job(n):
            await asyncio.sleep(0)
            return n

        async def main():
            return await asyncio.gather(job(1), job(2))

        self.t.set_trace_sink(self.sink)
        asyncio.run(main())
        self.assertEqual(len({e["traceId"] for e in self.sink.events}), 2)

    def test_an_async_error_is_recorded_and_rethrown(self):
        error = KeyError("missing")

        @self.t.traced
        async def fail():
            raise error

        self.t.set_trace_sink(self.sink)
        with self.assertRaises(KeyError) as caught:
            asyncio.run(fail())
        self.assertIs(caught.exception, error)
        self.assertEqual((self.data()["status"], self.data()["attributes"]["error.type"]), ("ERROR", "KeyError"))

    def test_cancellation_records_an_error_span_and_stays_a_cancellation(self):
        @self.t.traced
        async def waits():
            await asyncio.sleep(30)

        async def main():
            task = asyncio.ensure_future(waits())
            await asyncio.sleep(0.01)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

        self.t.set_trace_sink(self.sink)
        asyncio.run(main())
        self.assertEqual(self.data()["status"], "ERROR")

    def test_the_scope_is_left_when_a_traced_async_call_ends(self):
        @self.t.traced
        async def inner():
            return 1

        @self.t.traced
        async def outer():
            await inner()
            await inner()

        self.t.set_trace_sink(self.sink)
        asyncio.run(outer())
        spans = [e["data"] for e in self.sink.events]
        self.assertEqual([s["parentSpanId"] for s in spans[:2]], [spans[2]["spanId"]] * 2)
        asyncio.run(inner())
        self.assertNotIn("parentSpanId", self.data())

    def test_a_call_in_asyncio_to_thread_nests_and_a_plain_thread_starts_a_new_trace(self):
        @self.t.traced
        def in_thread():
            return threading.current_thread().name

        @self.t.traced
        async def root():
            await asyncio.to_thread(in_thread)
            plain = threading.Thread(target=in_thread)
            plain.start()
            plain.join()

        self.t.set_trace_sink(self.sink)
        asyncio.run(root())
        first, second, parent = (e["data"] for e in self.sink.events)
        self.assertEqual(first["parentSpanId"], parent["spanId"])
        self.assertNotIn("parentSpanId", second)

    def test_trace_sink_scope_follows_awaits(self):
        @self.t.traced
        async def work():
            await asyncio.sleep(0)

        async def main():
            with self.t.trace_sink(self.sink):
                await work()
            await work()

        asyncio.run(main())
        self.assertEqual(len(self.sink.events), 1)

    def test_a_failed_stand_in_build_returns_the_original_awaitable(self):
        from unittest.mock import patch

        async def answer():
            return 42

        def refuse(*_args):
            raise RuntimeError("stand-in unavailable")

        self.t.set_trace_sink(self.sink)
        traced_call = self.t.traced(lambda value: value)
        for use_client in (False, True):
            original = answer()
            self.addCleanup(original.close)
            with patch.object(self.t, "_stand_in_class", return_value=refuse):
                if use_client:
                    client = self.t.wrap_openai(sync_client(lambda **body: original))
                    returned = client.chat.completions.create(model="m", messages=[])
                else:
                    returned = traced_call(original)
            self.assertIs(returned, original)
            self.assertEqual(asyncio.run(returned), 42)
        self.settle()
        self.assertEqual(self.sink.events, [])

    def test_suspended_calls_keep_their_scoped_sink_and_restore_the_callers(self):
        class Pause:
            def __await__(self):
                yield "paused"

        @self.t.traced
        def child(name):
            return name

        def check_own_sink(private):
            self.assertEqual([e["data"]["attributes"]["output"] for e in private.events], ["before", "after"])
            self.assertTrue(all("parentSpanId" not in e["data"] for e in private.events))

        self.t.set_trace_sink(self.sink)
        for deferred in (True, False):
            with self.subTest(deferred=deferred):
                private = ListSink()

                async def target():
                    with self.t.trace_sink(private):
                        child("before")
                        await Pause()
                        child("after")
                    child("restored")

                pending = self.t.traced(lambda: target())() if deferred else self.t.traced(target)()
                self.assertEqual(pending.send(None), "paused")
                child("caller")
                with self.assertRaises(StopIteration):
                    pending.send(None)
                check_own_sink(private)
                outer = self.sink.events[-3:]
                self.assertNotIn("parentSpanId", outer[0]["data"])
                self.assertEqual(outer[1]["data"]["parentSpanId"], outer[2]["data"]["spanId"])

        for asynchronous in (False, True):
            with self.subTest(asynchronous=asynchronous):
                private = ListSink()

                @self.t.traced
                def values():
                    with self.t.trace_sink(private):
                        try:
                            yield child("before")
                        finally:
                            child("after")

                @self.t.traced
                async def async_values():
                    with self.t.trace_sink(private):
                        try:
                            yield child("before")
                        finally:
                            child("after")

                async def read_and_close():
                    source = async_values()
                    self.assertEqual(await source.__anext__(), "before")
                    child("caller")
                    await source.aclose()

                if asynchronous:
                    asyncio.run(read_and_close())
                else:
                    source = values()
                    self.assertEqual(next(source), "before")
                    child("caller")
                    source.close()
                self.settle()
                check_own_sink(private)
                outside = self.sink.events[-2]["data"]
                self.assertEqual(outside["attributes"]["output"], "caller")
                self.assertNotIn("parentSpanId", outside)

    def test_a_callback_only_future_protocol_result_keeps_identity(self):
        class Future:
            _asyncio_future_blocking = False

            def __await__(self):
                return iter(())

            def add_done_callback(self, callback):
                self.callback = callback

            def cancelled(self):
                return False

            def exception(self):
                return None

            def result(self):
                return "done"

        self.t.set_trace_sink(self.sink)
        target = Future()
        self.assertTrue(asyncio.isfuture(target))
        self.assertIs(self.t.traced(lambda: target)(), target)
        target.callback(target)
        self.assertEqual(self.data()["status"], "OK")
        self.assertEqual(self.data()["attributes"]["output"], "done")

    def test_a_static_await_descriptor_keeps_native_await_semantics(self):
        class Result:
            @staticmethod
            def __await__():
                return iter(())

        async def read(value):
            return await value

        target = Result()
        self.assertIsNone(asyncio.run(read(target)))
        self.t.set_trace_sink(self.sink)
        self.assertIsNone(asyncio.run(read(self.t.traced(lambda: target)())))
        self.assertEqual(self.data()["status"], "OK")

    def test_manual_awaitable_steps_restore_the_callers_scope(self):
        import contextvars

        class Pause:
            def __await__(self):
                return (yield "paused")

        @self.t.traced
        def inner():
            return 1

        async def answer():
            inner()
            try:
                return await Pause()
            finally:
                inner()

        @self.t.traced
        def make():
            return answer()

        def step(operation):
            with self.t.trace_sink(self.sink):
                parent = self.t._scope.get()
                original = make()
                target = original._target
                self.addCleanup(target.close)
                iterator = original.__await__() if operation == "iterator" else original
                try:
                    self.assertEqual(iterator.send(None), "paused")
                    self.assertIs(self.t._scope.get(), parent, "suspension changed the caller's scope")
                    if operation == "close":
                        iterator.close()
                    elif operation == "throw":
                        with self.assertRaises(LookupError):
                            iterator.throw(LookupError())
                    else:
                        resumed = contextvars.copy_context()
                        with self.assertRaises(StopIteration) as ended:
                            resumed.run(iterator.send, 23)
                        self.assertEqual(ended.exception.value, 23)
                        self.assertIs(resumed.get(self.t._scope), parent)
                    self.assertIs(self.t._scope.get(), parent, "termination changed the caller's scope")
                    inner()
                    self.assertNotIn("parentSpanId", self.data())
                    outer = self.data(-2)
                    self.assertEqual(outer["name"], "make")
                    self.assertEqual([item["data"].get("parentSpanId") for item in self.sink.events[-4:-2]], [outer["spanId"]] * 2)
                finally:
                    iterator.close()

        for operation in ("return", "throw", "close", "iterator"):
            with self.subTest(operation=operation):
                contextvars.copy_context().run(step, operation)

    def test_a_sync_function_returning_an_awaitable_hands_back_one_of_the_same_class(self):
        class Request:
            """An awaitable that is also an async context manager, as an HTTP client's request object is."""

            def __init__(self):
                self.url = "http://127.0.0.1/orders"
                self.closed = False

            def __await__(self):
                yield from asyncio.sleep(0).__await__()
                return {"status": 200}

            async def __aenter__(self):
                await asyncio.sleep(0)
                return {"status": 201}

            async def __aexit__(self, *exc):
                self.closed = True

        fetch = self.t.traced(lambda: Request(), name="fetch")
        self.t.set_trace_sink(self.sink)

        async def main():
            pending = fetch()
            self.assertIsInstance(pending, Request)
            self.assertEqual(pending.url, "http://127.0.0.1/orders")
            self.assertEqual(await pending, {"status": 200})
            entered = fetch()
            async with entered as response:
                self.assertEqual(response, {"status": 201})
            self.assertTrue(entered.closed)

        asyncio.run(main())
        self.assertEqual([(e["data"]["name"], e["data"]["status"], e["data"]["attributes"]["output"]) for e in self.sink.events],
                         [("fetch", "OK", {"status": 200}), ("fetch", "OK", {"status": 201})])

    def test_a_returned_coroutine_runs_as_a_task_and_in_gather_and_records_one_span_each(self):
        async def work(value):
            await asyncio.sleep(0)
            return value * 2

        wrapped = self.t.traced(lambda value: work(value), name="outer")
        self.t.set_trace_sink(self.sink)

        async def main():
            pending = wrapped(4)
            self.assertTrue(asyncio.iscoroutine(pending))
            self.assertEqual(await asyncio.create_task(pending), 8)
            self.assertEqual(await asyncio.gather(wrapped(1), wrapped(2)), [2, 4])
            failing = wrapped(None)
            with self.assertRaises(TypeError):
                await failing

        asyncio.run(main())
        self.assertEqual(sorted((e["data"]["status"], json.dumps(e["data"]["attributes"].get("output"))) for e in self.sink.events),
                         [("ERROR", "null"), ("OK", "2"), ("OK", "4"), ("OK", "8")])

    def test_an_awaitable_that_is_dropped_without_being_awaited_records_a_not_awaited_error(self):
        class Never:
            def __await__(self):
                yield
                return 1

        wrapped = self.t.traced(lambda: Never(), name="never")
        client = self.t.wrap_openai(sync_client(lambda **body: Never()))
        self.t.set_trace_sink(self.sink)
        pending = wrapped()
        created = client.chat.completions.create(model="m", messages=[])
        del pending, created
        gc.collect()
        wait_for(lambda: len(self.sink.events) >= 2)
        self.assertEqual(sorted((e["data"]["name"], e["data"]["status"], e["data"]["attributes"].get("error.type")) for e in self.sink.events),
                         [("never", "ERROR", "not_awaited"), ("openai.chat.completions.create", "ERROR", "not_awaited")])

    def test_a_returned_future_that_fails_unhandled_is_still_reported_by_asyncio(self):
        async def boom():
            raise ValueError("boom")

        start = self.t.traced(lambda: asyncio.ensure_future(boom()), name="start")
        self.t.set_trace_sink(self.sink)
        reported = []

        async def main():
            asyncio.get_running_loop().set_exception_handler(lambda loop, context: reported.append(context["message"]))
            task = start()
            await asyncio.sleep(0.01)
            del task
            gc.collect()

        asyncio.run(main())
        self.assertEqual(reported, ["Task exception was never retrieved"])
        self.assertEqual((self.data()["status"], self.data()["attributes"]["error.type"]), ("ERROR", "ValueError"))

    def test_awaitable_stand_ins_match_coroutine_detection(self):
        import types

        @types.coroutine
        def legacy():
            if False:
                yield
            return 17

        class StepOnly:
            __slots__ = ()

            def __await__(self):
                return iter(())

            def send(self, value):
                return self.__await__().send(value)

            def throw(self, error):
                raise error

        class Complete(StepOnly):
            __slots__ = ()

            def close(self):
                return None

        class AwaitOnly:
            __slots__ = ()

            def __await__(self):
                return iter(())

        self.t.set_trace_sink(self.sink)
        traced = self.t.traced(lambda value: value)
        for create in (legacy, StepOnly, Complete, AwaitOnly):
            with self.subTest(kind=create.__name__):
                raw = create()
                wrapped = traced(raw)
                self.assertIsNot(wrapped, raw)
                self.assertEqual(asyncio.iscoroutine(wrapped), asyncio.iscoroutine(raw))
                self.assertEqual(inspect.isawaitable(wrapped), inspect.isawaitable(raw))
                self.assertEqual(hasattr(wrapped, "close"), hasattr(raw, "close"))
                self.assertEqual(asyncio.run(_await(wrapped)), 17 if create is legacy else None)

    def test_next_is_exposed_only_on_iterable_coroutine_targets(self):
        import types

        @types.coroutine
        def legacy():
            yield "pause"

        async def native():
            return 1

        self.t.set_trace_sink(self.sink)
        raw_native = native()
        self.addCleanup(raw_native.close)
        awaitable = self.t.traced(lambda: raw_native)()
        with self.assertRaises(TypeError):
            next(awaitable)
        self.assertEqual(asyncio.run(awaitable), 1)
        awaitable = self.t.traced(legacy)()
        self.addCleanup(awaitable.close)
        self.assertEqual(next(awaitable), "pause")
        with self.assertRaises(StopIteration):
            next(awaitable)

    def test_the_stand_in_keeps_the_awaitables_own_protocols_and_no_others(self):
        class Feed:
            def __init__(self):
                self.items = [1, 2]

            def __await__(self):
                yield from asyncio.sleep(0).__await__()
                return "awaited"

            def __aiter__(self):
                return self

            async def __anext__(self):
                if not self.items:
                    raise StopAsyncIteration
                return self.items.pop(0)

            def __len__(self):
                return len(self.items)

        class Plain:
            def __await__(self):
                yield from asyncio.sleep(0).__await__()
                return 1

        feed = self.t.traced(lambda: Feed(), name="feed")
        plain = self.t.traced(lambda: Plain(), name="plain")
        self.t.set_trace_sink(self.sink)

        async def main():
            stream = feed()
            self.assertEqual(len(stream), 2)
            self.assertEqual([item async for item in stream], [1, 2])
            self.assertEqual(await feed(), "awaited")
            pending = plain()
            self.assertFalse(asyncio.iscoroutine(pending))
            self.assertFalse(isinstance(pending, collections.abc.Coroutine))
            self.assertEqual(await pending, 1)

        asyncio.run(main())

    def test_a_returned_coroutine_closed_or_cancelled_before_it_starts_records_a_span(self):
        async def work():
            await asyncio.sleep(0)
            return 1

        wrapped = self.t.traced(lambda: work(), name="work")
        self.t.set_trace_sink(self.sink)
        wrapped().close()

        async def main():
            task = asyncio.ensure_future(wrapped())
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

        asyncio.run(main())
        gc.collect()
        self.assertEqual([(e["data"]["status"], e["data"]["attributes"].get("error.type")) for e in self.sink.events],
                         [("ERROR", "not_awaited"), ("ERROR", "CancelledError")])

    def test_wrap_openai_create_keeps_the_clients_signature_and_stays_a_coroutine_function(self):
        class AsyncCompletions:
            async def create(self, *, model, messages, stream=False):
                return reply()

        class SyncCompletions:
            def create(self, *, model, messages, stream=False):
                return reply()

        for completions, is_async in ((AsyncCompletions(), True), (SyncCompletions(), False)):
            client = SimpleNamespace(api_key=KEY, chat=SimpleNamespace(completions=completions))
            create = self.t.wrap_openai(client).chat.completions.create
            self.assertEqual(inspect.iscoroutinefunction(create), is_async)
            self.assertEqual(inspect.signature(create), inspect.signature(completions.create))
            self.assertEqual(create.__name__, "create")
        self.t.set_trace_sink(self.sink)
        answer = asyncio.run(self.t.wrap_openai(SimpleNamespace(chat=SimpleNamespace(completions=AsyncCompletions()))).chat.completions.create(
            model="m", messages=[]))
        self.assertEqual(answer, reply())
        self.assertEqual(self.data()["status"], "OK")


class WeirdValues(unittest.TestCase):
    """Recording cannot change a call: values that throw when read leave the result and the error alone."""

    def setUp(self):
        self.t = importlib.import_module("omega_client.tracing")
        self.sink = ListSink()
        self.t.set_trace_sink(self.sink)
        self.addCleanup(self.t.set_trace_sink, None)

    def test_values_that_throw_when_read_are_passed_and_returned_unchanged(self):
        class Hostile:
            def __repr__(self):
                raise RuntimeError("repr")

            __str__ = __repr__

            def __getattr__(self, name):
                raise RuntimeError("getattr " + name)

            def __iter__(self):
                raise RuntimeError("iter")

            def __len__(self):
                raise RuntimeError("len")

            def __eq__(self, other):
                raise RuntimeError("eq")

            __hash__ = None

            @property
            def __dict__(self):
                raise RuntimeError("dict")

        hostile = Hostile()
        echoed = self.t.traced(lambda value, other=None: value, name="echo")(hostile, other=hostile)
        self.assertIs(echoed, hostile)
        data = self.sink.events[0]["data"]
        self.assertEqual(data["status"], "OK")
        self.assertIn("input", data["attributes"])

    def test_a_result_whose_class_throws_when_read_is_returned_as_it_is(self):
        class Lazy:
            """A lazy proxy whose __class__ cannot be read until it is loaded."""

            @property
            def __class__(self):
                raise RuntimeError("not loaded")

        lazy = Lazy()
        self.assertIs(self.t.traced(lambda: lazy, name="lazy")(), lazy)
        client = self.t.wrap_openai(sync_client(lambda **body: lazy))
        self.assertIs(client.chat.completions.create(model="m", messages=[]), lazy)
        self.assertEqual([(e["data"]["name"], e["data"]["status"]) for e in self.sink.events],
                         [("lazy", "OK"), ("openai.chat.completions.create", "OK")])
        self.assertEqual(self.sink.events[0]["data"]["attributes"]["output"], "[Lazy]")

    def test_a_custom_mapping_is_recorded_by_type_without_reading_its_values(self):
        class Boom(collections.abc.Mapping):
            def __getitem__(self, key):
                raise RuntimeError("getitem")

            def __iter__(self):
                raise RuntimeError("iter")

            def __len__(self):
                return 1

        boom = Boom()
        self.assertIs(self.t.traced(lambda value: value)(boom), boom)
        self.assertEqual(self.sink.events[0]["data"]["attributes"]["input"], {"value": "[Boom]"})

    def test_a_user_dict_is_recorded_by_type_in_arguments_results_and_yields(self):
        marker = "sample mapping content"
        value = collections.UserDict(note=marker)

        @self.t.traced
        def produce():
            yield value

        self.assertIs(self.t.traced(lambda item: item)(value), value)
        self.assertIs(list(produce())[0], value)
        echoed, produced = self.sink.events
        attributes = echoed["data"]["attributes"]
        self.assertEqual(attributes["input"], {"item": "[UserDict]"})
        self.assertEqual(attributes["output"], "[UserDict]")
        self.assertEqual(produced["data"]["attributes"]["output"], ["[UserDict]"])
        self.assertNotIn(marker, json.dumps(self.sink.events))

    def test_snapshot_does_not_read_proxy_classes_or_call_mapping_methods(self):
        calls = []

        class Proxy:
            @property
            def __class__(self):
                calls.append("class")
                return dict

            @property
            def __dict__(self):
                calls.append("dict")
                return {"unexpected": True}

        class CustomMapping(collections.abc.Mapping):
            __slots__ = ()

            def __len__(self):
                calls.append("len")
                return 1

            def __iter__(self):
                calls.append("iter")
                return iter(["x"])

            def __getitem__(self, item):
                calls.append("getitem")
                return item

            def items(self):
                calls.append("items")
                return [("x", 1)]

        class Meta(type):
            @property
            def __name__(self):
                calls.append("name")
                return "other"

        class Named(metaclass=Meta):
            __slots__ = ()

        marker = Proxy()
        self.assertIs(self.t.traced(lambda values: values[0])([marker, CustomMapping(), Named(), "readable"]), marker)
        self.assertEqual(calls, [])
        self.assertEqual(self.sink.events[-1]["data"]["attributes"]["input"]["values"], ["[Proxy]", "[CustomMapping]", "[Named]", "readable"])

    def test_a_dict_subclass_is_read_without_calling_its_overrides(self):
        class Quiet(dict):
            def __getitem__(self, key):
                raise RuntimeError("getitem")

            def items(self):
                raise RuntimeError("items")

        self.t.traced(lambda value: None)(Quiet(a=1))
        self.assertEqual(self.sink.events[0]["data"]["attributes"]["input"], {"value": {"a": 1}})

    def test_an_error_that_throws_when_read_is_rethrown_as_it_is(self):
        class Bad(Exception):
            def __str__(self):
                raise RuntimeError("str")

            @property
            def status_code(self):
                raise RuntimeError("status")

        error = Bad("x")

        def fail():
            raise error

        with self.assertRaises(Bad) as caught:
            self.t.traced(fail)()
        self.assertIs(caught.exception, error)
        data = self.sink.events[0]["data"]
        self.assertEqual(data["status"], "ERROR")
        self.assertEqual(data["attributes"]["error.type"], "Bad")

    def test_a_signature_that_cannot_be_bound_still_records_the_call(self):
        calls = []

        class Callable:
            def __call__(self, *args, **kwargs):
                calls.append((args, kwargs))
                return "ok"

            @property
            def __signature__(self):
                raise RuntimeError("signature")

        self.assertEqual(self.t.traced(Callable(), name="odd")(1, b=2), "ok")
        self.assertEqual(calls, [((1,), {"b": 2})])
        self.assertEqual(self.sink.events[0]["data"]["attributes"]["input"], {"args": [1], "kwargs": {"b": 2}})

    def test_unusual_values_are_recorded_without_calling_user_code(self):
        called = []

        class Tracks:
            def __repr__(self):
                called.append("repr")
                return "Tracks"

        @dataclasses.dataclass
        class Point:
            x: int
            token: str

        self.t.traced(lambda *a: None)(Tracks(), b"bytes", {1, 2}, Point(1, "abc"), float("nan"), float("inf"), 2**70, (1, 2), range(3))
        self.assertEqual(called, [])
        value = self.sink.events[0]["data"]["attributes"]["input"]["a"]
        self.assertEqual(value[0], "[Tracks]")
        self.assertEqual(value[1], "[bytes]")
        self.assertEqual(sorted(value[2]), [1, 2])
        self.assertEqual(value[3], {"x": 1, "token": "[redacted]"})
        self.assertEqual(value[4:6], [None, None])
        self.assertEqual(value[6], 2**70)
        self.assertEqual(value[7], [1, 2])
        self.assertEqual(value[8], "[range]")

    def test_dates_ids_paths_and_decimals_are_recorded_as_text_and_slotted_objects_by_type(self):
        import datetime, decimal, pathlib, uuid

        class Slotted:
            __slots__ = ("a",)

        unique = uuid.UUID("12345678-1234-5678-1234-567812345678")
        self.t.traced(lambda *a: None)(datetime.datetime(2026, 1, 2, 3, 4, 5), datetime.date(2026, 1, 2), unique, pathlib.Path("/x/y"), decimal.Decimal("1.50"), Slotted())
        self.assertEqual(self.sink.events[0]["data"]["attributes"]["input"]["a"],
                         ["2026-01-02T03:04:05", "2026-01-02", str(unique), "/x/y", "1.50", "[Slotted]"])

    def test_builtin_subclasses_are_read_without_their_own_methods_and_long_inputs_are_not_walked(self):
        called = []

        class L(list):
            def __getitem__(self, index):
                called.append("getitem")
                return 0

            def __iter__(self):
                called.append("iter")
                return iter(())

        class I(int):
            def __int__(self):
                called.append("int")
                return 0

        class Endless(collections.abc.Mapping):
            def __getitem__(self, key):
                return key

            def __iter__(self):
                return iter(range(10**12))

            def __len__(self):
                return 10**12

        self.t.traced(lambda *a: None)(L([1, 2]), I(5), Endless())
        value = self.sink.events[0]["data"]["attributes"]["input"]["a"]
        self.assertEqual((called, value[0], value[1]), ([], [1, 2], 5))
        self.assertEqual(value[2], "[Endless]")

    def test_keys_with_a_lone_surrogate_and_huge_integers_do_not_lose_the_span(self):
        import os
        path = tempfile.mkdtemp(prefix="omega-tracing-k-")
        self.addCleanup(shutil.rmtree, path, True)
        file = os.path.join(path, "s.json")
        self.t.set_trace_sink(self.t.FileTraceSink(file))
        self.t.traced(lambda mapping, big: None, name="keys")({os.fsdecode(b"bad\xff.txt"): 1}, 10**5000)
        events = json.loads(Path(file).read_text(encoding="utf-8"))
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["data"]["attributes"]["input"]["big"], "[integer too large]")
        self.assertEqual(list(events[0]["data"]["attributes"]["input"]["mapping"].values()), [1])

    def test_a_cyclic_value_is_cut_by_the_depth_limit(self):
        cycle = []
        cycle.append(cycle)
        self.t.traced(lambda value: value)(cycle)
        self.assertEqual(self.sink.events[0]["data"]["attributes"]["input"], {"value": [[["[too deep]"]]]})

    def test_lone_surrogates_are_replaced_so_the_event_is_valid_json_text(self):
        self.t.traced(lambda text: text)("a\ud800b")
        json.dumps(self.sink.events[0], ensure_ascii=False).encode("utf-8")


class Masking(unittest.TestCase):
    def setUp(self):
        self.t = importlib.import_module("omega_client.tracing")
        self.sink = ListSink()
        self.t.set_trace_sink(self.sink)
        self.addCleanup(self.t.set_trace_sink, None)

    def recorded(self, value):
        self.t.traced(lambda value: None)(value)
        return self.sink.events[-1]["data"]["attributes"]["input"]["value"]

    def test_credential_named_fields_are_masked_and_token_counts_are_kept(self):
        value = self.recorded({"api_key": "abc", "apiKey": "abc", "Authorization": "Bearer abc", "set-cookie": "s=1", "password": None,
                               "client_secret": {"nested": 1}, "access-token": "t", "prompt_tokens": 18, "total_tokens": 24,
                               "tokens": 3, "refresh_token": 5, "secretRef": "vault/x", "credentialRefs": ["a"], "name": "ok"})
        self.assertEqual(value, {"api_key": "[redacted]", "apiKey": "[redacted]", "Authorization": "[redacted]", "set-cookie": "[redacted]",
                                 "password": "[redacted]", "client_secret": "[redacted]", "access-token": "[redacted]",
                                 "prompt_tokens": 18, "total_tokens": 24, "tokens": 3, "refresh_token": "[redacted]", "secretRef": "vault/x",
                                 "credentialRefs": ["a"], "name": "ok"})

    def test_a_secret_shape_in_text_is_masked(self):
        text = (f"key {KEY} gh ghp_{'a' * 30} aws AKIA{'A' * 16} https://user:pw@example.com/x?key=abc&token=zzz "
                f"Authorization: Bearer abc.def password=hunter22 eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl")
        out = self.recorded(text)
        for leaked in (KEY, "ghp_", "AKIA", "user:pw", "abc.def", "hunter22", "eyJhbGciOiJI", "zzz"):
            self.assertNotIn(leaked, out)
        self.assertIn("[redacted]", out)
        self.assertIn("example.com", out)

    def test_a_secret_used_as_a_key_is_masked_like_a_value(self):
        value = self.recorded({KEY: "first", f"ghp_{'a' * 30}": "second", "plain": "third"})
        self.assertNotIn(KEY, json.dumps(value))
        self.assertNotIn("ghp_", json.dumps(value))
        self.assertEqual(sorted(value.values()), ["first", "second", "third"])
        self.assertEqual(value["plain"], "third")
        self.t.traced(lambda **options: None, name="options")(**{KEY: 1})
        self.assertNotIn(KEY, json.dumps(self.sink.events[-1]))
        client_key = "plainclientvalue42"
        client = self.t.wrap_openai(sync_client(lambda **body: reply(), api_key=client_key))
        client.chat.completions.create(model="m", messages=[{client_key: "hello"}], metadata={client_key: 1})
        self.assertNotIn(client_key, json.dumps(self.sink.events[-1]))

    def test_bearer_tokens_header_and_cookie_text_and_signed_urls_are_masked(self):
        opaque = "Zm9vYmFyYmF6cXV4MTIzNDU2"
        cases = [f"retry with Bearer {opaque} please", f'{{"Authorization": "Bearer {opaque}"}}', f"{{'authorization': 'Token {opaque}'}}",
                 f'{{"Cookie": "session={opaque}; theme=dark"}}', f"Cookie: session={opaque}; theme=dark", f"Set-Cookie: sid={opaque}; Path=/",
                 f"https://blob.example.com/c/x?sv=2024-01-01&sig={opaque}&se=2026", f"https://s3.example.com/x?X-Amz-Signature={opaque}&a=1"]
        for text in cases:
            self.assertNotIn(opaque, self.recorded(text), text)
        self.assertEqual(self.recorded("the Bearer scheme sends a token"), "the Bearer scheme sends a token")
        self.assertIn("blob.example.com", self.recorded(cases[6]))

    def test_a_key_glued_to_a_word_character_is_masked(self):
        for text in (f"id_{KEY}", f"AKIA{'B' * 16}_prod", f"x_ghp_{'a' * 36}"):
            out = self.recorded(text)
            self.assertIn("[redacted]", out, text)
        self.assertEqual(self.recorded("task-0123456789abcdefghijklmnop"), "task-0123456789abcdefghijklmnop")

    def test_more_credential_names_are_masked(self):
        names = ("private_key", "privateKey", "session", "session_id", "sid", "passwd", "db_passwd", "jwt", "id_jwt", "pwd")
        value = self.recorded({**{name: "plain" for name in names}, "name": "ok", "position": "kept"})
        self.assertEqual(value, {**{name: "[redacted]" for name in names}, "name": "ok", "position": "kept"})

    def test_a_namedtuple_is_recorded_with_its_field_names_and_masked_by_them(self):
        Login = collections.namedtuple("Login", "user api_key")
        self.assertEqual(self.recorded(Login("ann", "plain-value-123")), {"user": "ann", "api_key": "[redacted]"})
        self.assertEqual(self.recorded((1, 2)), [1, 2])

    def test_header_text_is_masked_across_line_breaks_quotes_escapes_and_double_encoding(self):
        token, cookie, basic = "abc123xyz789", "zzz999qq", "dXNlcjpwYXNzd29yZA=="
        cases = [f"Authorization: Bearer\n{token}", f'Authorization: Bearer "{token}"', repr({"cookie": f"a='b'; sid={cookie}"}),
                 json.dumps({"headers": {"cookie": f'a="b"; sid={cookie}'}}), json.dumps({"authorization": f'Bearer x\\"{token}'}),
                 json.dumps(json.dumps({"Authorization": f"Basic {basic}", "Cookie": f"sid={cookie}; theme=dark"})),
                 json.dumps(json.dumps({"password": "".join(("abcd1234", "efgh5678"))}))]
        for text in cases:
            out = self.recorded(text)
            for secret in (token, cookie, basic, "abcd1234efgh5678"):
                self.assertNotIn(secret, out, text)
        for prose in ("cookie: chocolate chip", "authorization: required for this endpoint"):
            self.assertEqual(self.recorded(prose), prose)

    def test_more_credential_field_names_and_a_pgp_private_key_block_are_masked(self):
        names = ("accessKey", "access_key", "auth_key", "authkey", "credential", "bearer")
        self.assertEqual(self.recorded({name: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" for name in names}), {name: "[redacted]" for name in names})
        out = self.recorded("-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQdGBF4abcdefghijklmnopqrstuvwxyz0123\n-----END PGP PRIVATE KEY BLOCK-----")
        self.assertNotIn("lQdGBF4abcdefghijklmnopqrstuvwxyz0123", out)

    def test_a_wrapped_clients_key_is_masked_in_every_span_and_the_client_is_recorded_by_its_own_class(self):
        key = "".join(("01234567", "89abcdef")) * 3

        class Denied(Exception):
            pass

        def create(**body):
            raise Denied(f"Incorrect API key provided: {key}")

        class OpenAI:
            def __init__(self):
                self.api_key = key
                self.chat = SimpleNamespace(completions=SimpleNamespace(create=create))

        client = self.t.wrap_openai(OpenAI())

        @self.t.traced(name="ask")
        def ask(llm):
            return llm.chat.completions.create(model="m", messages=[])

        with self.assertRaises(Denied):
            ask(client)
        recorded = json.dumps(self.sink.events)
        self.assertNotIn(key, recorded)
        self.assertEqual(self.sink.events[-1]["data"]["attributes"]["input"]["llm"], "[OpenAI]")

    def test_a_private_key_block_is_masked(self):
        out = self.recorded("a -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY----- b")
        self.assertEqual(out, "a [redacted private key] b")

    def test_a_credential_assigned_to_a_secret_like_name_is_masked_and_the_name_stays(self):
        aws_val = "".join(("wJalrXUtnFEMI/", "K7MDENG/", "bPxRfiCYEXAMPLEKEY"))
        secret_tok = "".join(("Zx9fQ2mK", "7pLw3Rt8Vb"))
        db_pass = "".join(("s3cr3t", "!Pass#99x"))
        gl_tok = "".join(("glpat9aB3kL", "9mQ2xZ7vNp4Rt"))
        for text, secret in ((f"aws_secret_access_key = {aws_val}", "wJalrXUtnFEMI"),
                             (json.dumps({"client_secret": secret_tok}), secret_tok), (f"curl --password {secret_tok} host", secret_tok),
                             (f"DB_PASSWORD: {db_pass}", "s3cr3t"), (f"GITLAB_TOKEN={gl_tok}", gl_tok)):
            out = self.recorded(text)
            self.assertNotIn(secret, out)
            self.assertRegex(out, r"\[(?:REDACTED:secret\.assigned-value|redacted)\]")
        self.assertTrue(self.recorded("aws_secret_access_key = x").startswith("aws_secret_access_key"))

    def test_words_placeholders_and_limits_next_to_a_secret_like_name_stay_readable(self):
        text = "max_tokens: 4096, secretName: my-vault-entry-1, password: changeme123, token = process.env.TOKEN_VALUE"
        self.assertEqual(self.recorded(text), text)

    def test_a_private_key_with_no_end_line_is_masked_by_its_body(self):
        pem_hdr = "-----" + "BEGIN RSA PRIVATE KEY" + "-----"
        out = self.recorded(f"{pem_hdr}\nMIIEabcdefghijkl\nzzzzzzzz1234\n")
        self.assertNotIn("MIIEabcdefghijkl", out)
        self.assertNotIn("zzzzzzzz1234", out)

    def test_plain_text_stays_readable(self):
        self.assertEqual(self.recorded("Order A-1042 key=value ok"), "Order A-1042 key=value ok")

    def test_text_items_and_depth_are_bounded(self):
        out = self.recorded("x" * 2000)
        self.assertEqual(out, "x" * 1024 + "…")
        self.assertEqual(len(self.recorded(list(range(100)))), 32)
        self.assertEqual(len(self.recorded({str(n): n for n in range(100)})), 32)
        self.assertEqual(self.recorded({"a": {"b": {"c": {"d": 1}}}}), {"a": {"b": {"c": "[too deep]"}}})

    def test_masking_is_bounded_in_time_and_a_text_over_16384_characters_is_withheld(self):
        pem_hdr = "-----" + "BEGIN PRIVATE KEY" + "-----"
        cases = {"repeated key headers": pem_hdr * 600, "key headers with bodies": f"{pem_hdr}\nab" * 550,
                 "a long secret-like name": "secret" * 2700, "repeated headers past the cap": pem_hdr * 2000,
                 "ten megabytes": "a" * 10_000_000, "a run of backslashes": "\\" * 16000, "an unclosed quoted cookie": '"cookie": "' + "a" * 16000}
        for label, text in cases.items():
            started = time.perf_counter()
            out = self.recorded(text)
            elapsed = time.perf_counter() - started
            self.assertLess(elapsed, 0.25, f"{label}: {elapsed:.3f}s")
            self.assertLessEqual(len(out), 1025, label)
        self.assertEqual(self.recorded("x" * 16385), "[withheld: text over 16384 characters]")
        self.assertEqual(self.recorded("x" * 16384), "x" * 1024 + "…")
        blocks = self.recorded("a -----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY----- b " * 200)
        self.assertTrue(blocks.startswith("a [redacted private key] b a [redacted private key] b "), blocks[:80])
        self.assertNotIn("MIIEvQ", blocks)

    def test_names_are_compared_the_way_the_typescript_side_compares_them(self):
        self.assertEqual(self.recorded({"api\ufeffkey": "plain value", "pass word": "x"}), {"api\ufeffkey": "[redacted]", "pass word": "[redacted]"})

    def test_client_release_labels_are_readable_and_generated_settings_are_masked(self):
        import secrets
        import string

        def base62(length):
            return "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(length))

        labels = (
            ("acme-ReleaseCandidate2025", "Platform.BlueGreenDeploy2024", "team-Q3ReleaseTrain2025-eu"),
            ("org-CloudAPIRelease2025", "OrderRoutingWave2025", "north-PaymentGatewayV2-us"),
            ("accounts-QuarterlyLedger2025", "Talent.PeopleDirectoryV3", "store-InventoryRefresh2024-apac"),
            ("devops-RegionalFailover2025", "Core.CustomerIdentityV2", "search-IndexMigration2024-west"),
        )

        @self.t.traced
        def send(client, text):
            return client.chat.completions.create(model="m", messages=[{"role": "user", "content": text}])

        def record_settings(settings):
            text = " | ".join(settings)
            client = sync_client(lambda **body: reply(body["messages"][0]["content"]), api_key=base62(40))
            client.organization, client.project, client.default_headers["x-team"] = settings
            start = len(self.sink.events)
            self.assertEqual(send(self.t.wrap_openai(client), text), reply(text))
            spans = self.sink.events[start:]
            self.assertEqual(len(spans), 2)
            inputs = [span["data"]["attributes"]["input"] for span in spans]
            return inputs[0][0]["content"], inputs[1]["text"], json.dumps(spans)

        masked = 0
        for index in range(3):
            generated = ("sk-proj-" + base62(56), ".".join(secrets.token_urlsafe(24) for _ in range(3)), base62(40))
            _, _, spans = record_settings(generated[index:] + generated[:index])
            masked += sum(not any(value[i:i + 12] in spans for i in range(len(value) - 11)) for value in generated)
        self.assertEqual(masked, 9)

        readable = 0
        for settings in labels:
            request, traced, _ = record_settings(settings)
            readable += sum(label in request and label in traced for label in settings)
        self.assertEqual(readable, sum(map(len, labels)))

    def test_unindented_prose_below_an_authorization_heading_stays_readable(self):
        for sentence in ("Token handling is described below", "Bearer clients can refresh credentials",
                         "Basic authentication is an option", "Digest headers are documented here",
                         "Bot accounts must use a dedicated login", "Token identifiers are listed below"):
            text = "Authorization:\n" + sentence
            with self.subTest(sentence=sentence):
                self.assertEqual(self.recorded(text), text)

    def test_indented_authorization_distinguishes_prose_from_credentials(self):
        import base64
        import secrets
        import string

        def letters(length):
            return "".join(secrets.choice(string.ascii_lowercase) for _ in range(length))

        basic = base64.b64encode(f"{secrets.token_hex(3)}:{secrets.token_hex(4)}".encode()).decode()
        for scheme, value in (("Bearer", letters(40)), ("Basic", basic), ("Bot", letters(16)),
                              ("Token", letters(5) + letters(1).upper() + letters(6)),
                              ("Digest", letters(5) + "+" + letters(6)), ("", letters(11) + secrets.choice(string.digits))):
            for fold in ("\n ", "\n  ", "\n\t", "\r\n ", "\r\n  ", "\r\n\t"):
                prefix = "Authorization:" + fold + (scheme + " " if scheme else "")
                with self.subTest(scheme=scheme, fold=fold):
                    self.assertTrue(self.recorded(prefix + value) == prefix + "[redacted]")

        for sentence in ("Bearer tokens are rotated daily", "Basic credentials can be rotated",
                         "Token validation happens at the edge", "Digest headers use a different format",
                         "Bot accounts have a dedicated login", "Bearer keys are stored in the vault"):
            text = "Authorization:\r\n\t" + sentence
            with self.subTest(sentence=sentence):
                self.assertEqual(self.recorded(text), text)


def stream_of(items, then=None):
    def generate():
        yield from items
        if then is not None:
            raise then

    return generate()


class ContextStream:
    """A provider stream that is its own iterator and a context manager whose exit closes it, as OpenAI's ``Stream`` is."""

    def __init__(self, items):
        self._read = stream_of(items)

    def __iter__(self):
        return self

    def __next__(self):
        return next(self._read)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False

    def close(self):
        self._read.close()


async def astream_of(items, then=None):
    for item in items:
        await asyncio.sleep(0)
        yield item
    if then is not None:
        raise then


class WrapOpenAI(TracingCase):
    MESSAGES = [{"role": "user", "content": "Where is order A-1042?"}]

    def test_a_chat_completion_records_one_llm_span_and_returns_the_clients_own_answer(self):
        answer = reply()
        calls = []

        def create(**body):
            calls.append(body)
            return answer

        client = self.t.wrap_openai(sync_client(create))
        self.t.set_trace_sink(self.sink)
        got = client.chat.completions.create(model="gpt-4o-mini", messages=self.MESSAGES)
        self.assertIs(got, answer)
        self.assertEqual(calls, [{"model": "gpt-4o-mini", "messages": self.MESSAGES}])
        self.assertEqual(len(self.sink.events), 1)
        data = self.data()
        self.assertEqual((data["name"], data["status"]), ("openai.chat.completions.create", "OK"))
        self.assertEqual(data["attributes"], {
            "omega.span.kind": "llm", "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o-mini", "input": self.MESSAGES,
            "gen_ai.response.model": "gpt-4o-mini", "gen_ai.usage.input_tokens": 18, "gen_ai.usage.output_tokens": 6,
            "gen_ai.response.finish_reasons": ["stop"], "output": "Order A-1042 has shipped."})

    def check_unreadable_settings(self, unreadable_at_wrap):
        key = scratch_value()
        answer = reply(content=key)
        error = ValueError("provider rejected the request")

        class Client:
            unreadable = None

            def read_setting(self, name, value):
                if self.unreadable == name:
                    raise self.read_error(f"{name} is unavailable")
                return value

            @property
            def api_key(self):
                return self.read_setting("api_key", key)

            @property
            def default_headers(self):
                return self.read_setting("default_headers", {"Authorization": f"Bearer {key}"})

            @property
            def __class__(self):
                return self.read_setting("__class__", type(self))

        for setting, read_error in (("api_key", RuntimeError), ("default_headers", RuntimeError), ("api_key", LookupError),
                                    ("__class__", RuntimeError)):
            for asynchronous in (False, True):
                with self.subTest(setting=setting, read_error=read_error.__name__, asynchronous=asynchronous):
                    self.sink.events.clear()
                    calls = []

                    def create(*args, **kwargs):
                        calls.append((args, kwargs))
                        if kwargs["reject"]:
                            raise error
                        return answer

                    async def create_async(*args, **kwargs):
                        return create(*args, **kwargs)

                    client = Client()
                    client.chat = SimpleNamespace(completions=SimpleNamespace(create=create_async if asynchronous else create))
                    client.read_error = read_error
                    client.unreadable = setting if unreadable_at_wrap else None
                    try:
                        wrapped = self.t.wrap_openai(client)
                    except read_error as exc:
                        self.fail(f"settings blocked wrapping: {exc}")
                    self.assertIsNot(wrapped, client)
                    client.unreadable = setting

                    def call(reject):
                        try:
                            result = wrapped.chat.completions.create(self.MESSAGES, reject=reject)
                            return asyncio.run(result) if asynchronous else result
                        except read_error as exc:
                            self.fail(f"settings blocked the provider call: {exc}")

                    with self.t.trace_sink(self.sink):
                        self.assertIs(call(False), answer)
                        self.assertEqual(calls, [((self.MESSAGES,), {"reject": False})])
                        with self.assertRaises(ValueError) as caught:
                            call(True)
                        self.assertIs(caught.exception, error)
                        self.assertEqual(calls[1:], [((self.MESSAGES,), {"reject": True})])
                        self.assertEqual(len(self.sink.events), 0)
                        client.unreadable = None
                        self.assertIs(call(False), answer)
                        self.assertEqual(len(self.sink.events), 1)
                        self.assertEqual(self.data()["attributes"]["output"], "[redacted]")

    def test_unreadable_settings_at_wrapping_allow_provider_calls_without_spans(self):
        self.check_unreadable_settings(unreadable_at_wrap=True)

    def test_settings_that_become_unreadable_allow_provider_calls_without_spans(self):
        self.check_unreadable_settings(unreadable_at_wrap=False)

    def test_an_object_answer_with_attribute_fields_is_read_the_same_way(self):
        answer = SimpleNamespace(model="m", choices=[SimpleNamespace(message=SimpleNamespace(content="hi"), finish_reason="length")],
                                 usage=SimpleNamespace(prompt_tokens=1, completion_tokens=2))
        client = self.t.wrap_openai(sync_client(lambda **body: answer))
        self.t.set_trace_sink(self.sink)
        self.assertIs(client.chat.completions.create(model="m", messages=[]), answer)
        attrs = self.data()["attributes"]
        self.assertEqual((attrs["output"], attrs["gen_ai.usage.input_tokens"], attrs["gen_ai.response.finish_reasons"]), ("hi", 1, ["length"]))

    def test_generation_reads_each_answer_and_chunk_field_at_most_once(self):
        class Fields:
            def __init__(self, fields):
                self.fields = fields
                self.reads = collections.Counter()

            def read(self, name):
                self.reads[name] += 1
                return self.fields[name]

            @property
            def choices(self):
                return self.read("choices")

            @property
            def usage(self):
                return self.read("usage")

        class Answer(Fields):
            @property
            def model(self):
                model = self.read("model")
                if self.reads["model"] > 1:
                    raise RuntimeError("model was read twice")
                return model

        answer = Answer(reply(content="result", model="response-model", prompt=4, completion=2))
        items = [Fields({"choices": [{"delta": {"content": text}}], "usage": usage})
                 for text, usage in (("first", None), ("second", {"prompt_tokens": 5, "completion_tokens": 3}))]
        client = self.t.wrap_openai(sync_client(lambda **body: stream_of(items) if body.get("stream") else answer,
                                                api_key=scratch_value()))
        self.t.set_trace_sink(self.sink)

        self.assertEqual(list(client.chat.completions.create(model="m", stream=True)), items)
        attrs = self.data()["attributes"]
        self.assertEqual((attrs["output"], attrs["gen_ai.usage.input_tokens"], attrs["gen_ai.usage.output_tokens"]), ("firstsecond", 5, 3))
        for item in items:
            for name in ("usage", "choices"):
                self.assertLessEqual(item.reads[name], 1, name)

        self.assertIs(client.chat.completions.create(model="m"), answer)
        attrs = self.data()["attributes"]
        self.assertEqual((attrs["gen_ai.response.model"], attrs["gen_ai.response.finish_reasons"], attrs["output"],
                          attrs["gen_ai.usage.input_tokens"], attrs["gen_ai.usage.output_tokens"]),
                         ("response-model", ["stop"], "result", 4, 2))
        for name in ("model", "choices", "usage"):
            self.assertLessEqual(answer.reads[name], 1, name)

    def test_generation_attributes_keep_terminal_values_after_long_input(self):
        class Rejected(Exception):
            code = "capacity"

        def fail(**_body):
            raise Rejected()

        messages = [{"role": "user", "content": "x" * 1200} for _ in range(24)]
        self.t.set_trace_sink(self.sink)
        ok = self.t.wrap_openai(sync_client(lambda **_body: reply(content="answer")))
        rejected = self.t.wrap_openai(sync_client(fail))
        ok.chat.completions.create(model="m", messages=messages)
        self.assertEqual(self.data()["attributes"]["output"], "answer")
        with self.assertRaises(Rejected):
            rejected.chat.completions.create(model="m", messages=messages)
        self.assertEqual(self.data()["attributes"]["error.code"], "capacity")

    def test_output_and_error_codes_remain_readable_with_wide_metadata(self):
        class Rejected(Exception):
            code = "capacity"

        metadata = {f"info-{i}": "x" * 1200 for i in range(24)}
        self.t.set_trace_sink(self.sink)
        self.assertEqual(self.t.traced(lambda: "answer", metadata=metadata)(), "answer")
        self.assertEqual(self.data()["attributes"]["output"], "answer")

        @self.t.traced(metadata=metadata)
        def fail():
            raise Rejected()

        with self.assertRaises(Rejected):
            fail()
        self.assertEqual(self.data()["attributes"]["error.code"], "capacity")

    def test_generation_masks_values_in_request_and_response_labels(self):
        value = f"{random.Random(83).getrandbits(128):032x}"
        result = reply()
        result["model"] = f"provider {value} model"
        result["choices"][0]["finish_reason"] = value
        client = sync_client(lambda **body: result)
        client.api_key = value
        self.t.set_trace_sink(self.sink)
        wrapped = self.t.wrap_openai(client)
        self.assertIs(wrapped.chat.completions.create(model=value, messages=[]), result)
        recorded = self.data()["attributes"]
        self.assertEqual(recorded["gen_ai.request.model"], "[redacted]")
        self.assertEqual(recorded["gen_ai.response.model"], "provider [redacted] model")
        self.assertEqual(recorded["gen_ai.response.finish_reasons"], ["[redacted]"])

    def test_generation_usage_omits_negative_counts_and_uses_a_valid_alias(self):
        def create(**_body):
            answer = reply()
            answer["usage"] = {"prompt_tokens": -3, "input_tokens": 0, "completion_tokens": -2, "total_tokens": -5,
                               "prompt_tokens_details": {"cached_tokens": -1},
                               "input_tokens_details": {"cached_tokens": 2},
                               "completion_tokens_details": {"reasoning_tokens": 0}}
            return answer

        self.t.set_trace_sink(self.sink)
        wrapped = self.t.wrap_openai(sync_client(create))
        wrapped.chat.completions.create(model="m", messages=[])
        usage = {name: value for name, value in self.data()["attributes"].items() if name.startswith("gen_ai.usage.")}
        self.assertEqual(usage, {"gen_ai.usage.input_tokens": 0, "gen_ai.usage.cache_read.input_tokens": 2,
                                 "gen_ai.usage.reasoning.output_tokens": 0})

    def test_responses_api_style_usage_names_are_read(self):
        answer = {"model": "m", "usage": {"input_tokens": 3, "output_tokens": 4}}
        client = self.t.wrap_openai(sync_client(lambda **body: answer))
        self.t.set_trace_sink(self.sink)
        client.chat.completions.create(model="m", messages=[])
        attrs = self.data()["attributes"]
        self.assertEqual((attrs["gen_ai.usage.input_tokens"], attrs["gen_ai.usage.output_tokens"]), (3, 4))

    def test_the_clients_key_and_headers_are_not_recorded_and_the_key_is_masked_where_it_appears(self):
        client = self.t.wrap_openai(sync_client(lambda **body: reply(content=f"your key is {KEY}")))
        self.t.set_trace_sink(self.sink)
        client.chat.completions.create(model="m", messages=[{"role": "user", "content": f"use {KEY} and Bearer {KEY}"}], api_key=KEY,
                                       extra_headers={"Authorization": f"Bearer {KEY}"})
        text = json.dumps(self.sink.events)
        self.assertNotIn(KEY, text)
        self.assertNotIn("alpha", text)

    def test_a_clients_non_secret_default_headers_do_not_alter_the_recorded_text(self):
        class Client:
            api_key = KEY
            chat = SimpleNamespace(completions=SimpleNamespace(create=lambda **body: reply()))

            @property
            def default_headers(self):
                hdr_key = "".join(("header-", "key-", "123456"))
                return {"Accept": "application/json", "User-Agent": "OpenAI/Python 1.30.1", "Authorization": f"Bearer {KEY}", "X-Api-Key": hdr_key}

        wrapped = self.t.wrap_openai(Client())
        self.t.set_trace_sink(self.sink)
        wrapped.chat.completions.create(model="m", messages=[{"role": "user", "content": "Accept: application/json from OpenAI/Python 1.30.1 with header-key-123456"}])
        self.assertEqual(self.data()["attributes"]["input"][0]["content"], "Accept: application/json from OpenAI/Python 1.30.1 with [redacted]")

    def test_an_awaitable_that_is_not_a_coroutine_is_recorded_when_it_settles(self):
        class Later:
            def __init__(self, fail):
                self.fail = fail

            def __await__(self):
                yield from asyncio.sleep(0.01).__await__()
                if self.fail:
                    raise ValueError("boom")
                return {"answer": 1}

        traced_later = self.t.traced(lambda fail: Later(fail), name="later")
        created = self.t.wrap_openai(sync_client(lambda **body: Later(body["fail"])))
        self.t.set_trace_sink(self.sink)

        async def main():
            self.assertEqual(await traced_later(False), {"answer": 1})
            with self.assertRaises(ValueError):
                await traced_later(True)
            with self.assertRaises(ValueError):
                await created.chat.completions.create(model="m", messages=[], fail=True)

        asyncio.run(main())
        self.assertEqual([(e["data"]["name"], e["data"]["status"]) for e in self.sink.events],
                         [("later", "OK"), ("later", "ERROR"), ("openai.chat.completions.create", "ERROR")])
        self.assertEqual(self.sink.events[0]["data"]["attributes"]["output"], {"answer": 1})

    def test_the_view_works_as_a_context_manager_like_the_client(self):
        log = []

        class Client:
            chat = SimpleNamespace(completions=SimpleNamespace(create=lambda **body: reply()))

            def __enter__(self):
                log.append("enter")
                return self

            def __exit__(self, *exc):
                log.append("exit")

            async def __aenter__(self):
                log.append("aenter")
                return self

            async def __aexit__(self, *exc):
                log.append("aexit")

        wrapped = self.t.wrap_openai(Client())
        with wrapped as entered:
            self.assertIs(entered, wrapped)

        async def main():
            async with wrapped as entered:
                self.assertIs(entered, wrapped)

        asyncio.run(main())
        self.assertEqual(log, ["enter", "exit", "aenter", "aexit"])

    def test_options_name_metadata_and_capture_content(self):
        client = self.t.wrap_openai(sync_client(lambda **body: reply()), name="ask", metadata={"team": "a", "token": "t"}, capture_content=False)
        self.t.set_trace_sink(self.sink)
        client.chat.completions.create(model="m", messages=self.MESSAGES)
        data = self.data()
        self.assertEqual(data["name"], "ask")
        self.assertEqual(data["attributes"]["metadata"], {"team": "a", "token": "[redacted]"})
        self.assertNotIn("input", data["attributes"])
        self.assertNotIn("output", data["attributes"])
        self.assertEqual(data["attributes"]["gen_ai.usage.input_tokens"], 18)

    def test_a_failed_call_records_an_error_span_and_throws_the_clients_error(self):
        class Unauthorized(Exception):
            status_code = 401

        error = Unauthorized(f"Incorrect API key provided: {KEY}")

        def create(**body):
            raise error

        client = self.t.wrap_openai(sync_client(create))
        self.t.set_trace_sink(self.sink)
        with self.assertRaises(Unauthorized) as caught:
            client.chat.completions.create(model="m", messages=self.MESSAGES)
        self.assertIs(caught.exception, error)
        data = self.data()
        self.assertEqual(data["status"], "ERROR")
        self.assertEqual((data["attributes"]["error.type"], data["attributes"]["http.response.status_code"]), ("Unauthorized", 401))
        self.assertNotIn(KEY, json.dumps(data))

    def test_with_no_sink_the_call_goes_straight_through(self):
        answer = reply()
        client = self.t.wrap_openai(sync_client(lambda **body: answer))
        self.assertIs(client.chat.completions.create(model="m", messages=[]), answer)
        self.assertEqual(self.sink.events, [])

    def test_a_client_without_chat_completions_create_is_refused(self):
        for bad in (object(), SimpleNamespace(chat=SimpleNamespace()), SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=1)))):
            with self.assertRaises(TypeError) as caught:
                self.t.wrap_openai(bad)
            self.assertIn("chat.completions.create", str(caught.exception))

    def test_a_generation_nests_under_the_traced_call_that_made_it(self):
        client = self.t.wrap_openai(sync_client(lambda **body: reply()))

        @self.t.traced(name="answer")
        def answer(question):
            return client.chat.completions.create(model="m", messages=[{"role": "user", "content": question}])["choices"][0]["message"]["content"]

        self.t.set_trace_sink(self.sink)
        self.assertEqual(answer("Where?"), "Order A-1042 has shipped.")
        child, parent = (e["data"] for e in self.sink.events)
        self.assertEqual((child["name"], parent["name"]), ("openai.chat.completions.create", "answer"))
        self.assertEqual(child["parentSpanId"], parent["spanId"])
        self.assertEqual(self.sink.events[0]["traceId"], self.sink.events[1]["traceId"])

    def test_the_wrapper_is_a_view_of_the_client(self):
        client = sync_client(lambda **body: reply())
        wrapped = self.t.wrap_openai(client)
        self.assertIs(wrapped.chat, wrapped.chat)
        self.assertIs(wrapped.chat.completions, wrapped.chat.completions)
        self.assertEqual((wrapped.api_key, wrapped.default_headers["x-team"]), (KEY, "alpha"))
        self.assertIsInstance(wrapped, type(client))
        wrapped.extra = 1
        self.assertEqual(client.extra, 1)
        self.assertIn("chat", dir(wrapped))
        del wrapped.extra
        self.assertFalse(hasattr(client, "extra"))
        client.chat.completions.other = "x"
        self.assertEqual(wrapped.chat.completions.other, "x")
        with self.assertRaises(AttributeError):
            wrapped.missing

    def test_a_frozen_slotted_client_is_traced_and_left_as_it_is(self):
        class Completions:
            __slots__ = ("create",)

            def __init__(self):
                object.__setattr__(self, "create", lambda **body: reply())

            def __setattr__(self, name, value):
                raise AttributeError("frozen")

        class Chat:
            __slots__ = ("completions",)

            def __init__(self):
                object.__setattr__(self, "completions", Completions())

            def __setattr__(self, name, value):
                raise AttributeError("frozen")

        @dataclasses.dataclass(frozen=True)
        class Client:
            api_key: str
            chat: Chat

        client = Client(KEY, Chat())
        wrapped = self.t.wrap_openai(client)
        self.t.set_trace_sink(self.sink)
        self.assertEqual(wrapped.chat.completions.create(model="m", messages=[])["model"], "gpt-4o-mini")
        self.assertEqual(len(self.sink.events), 1)
        self.assertEqual(client.chat.completions.create(model="m", messages=[])["model"], "gpt-4o-mini")
        self.assertEqual(len(self.sink.events), 1)

    def test_a_client_made_by_with_options_is_traced_too(self):
        calls = []

        def make(options):
            client = sync_client(lambda **body: calls.append(options) or reply())
            client.with_options = lambda **more: make({**options, **more})
            return client

        wrapped = self.t.wrap_openai(make({}), name="chat")
        self.t.set_trace_sink(self.sink)
        answer = wrapped.with_options(timeout=5).chat.completions.create(model="m", messages=[])
        self.assertEqual(answer, reply())
        self.assertEqual(calls, [{"timeout": 5}])
        self.assertEqual([(e["data"]["name"], e["data"]["status"]) for e in self.sink.events], [("chat", "OK")])

    def test_wrapping_a_wrapped_client_records_one_span(self):
        client = self.t.wrap_openai(self.t.wrap_openai(sync_client(lambda **body: reply())), name="outer")
        self.t.set_trace_sink(self.sink)
        client.chat.completions.create(model="m", messages=[])
        self.assertEqual([e["data"]["name"] for e in self.sink.events], ["outer"])

    def test_the_views_of_parts_the_client_makes_afresh_are_not_kept(self):
        import weakref
        made = []

        class Part:
            def __init__(self, **fields):
                self.__dict__.update(fields)

        class Client:
            api_key = KEY

            @property
            def chat(self):
                part = Part(completions=Part(create=lambda **body: reply()))
                made.append(weakref.ref(part))
                return part

        wrapped = self.t.wrap_openai(Client())
        for _ in range(50):
            wrapped.chat.completions.create(model="m", messages=[])
        gc.collect()
        self.assertLessEqual(sum(ref() is not None for ref in made), 2)

    def test_a_create_patched_after_wrapping_is_the_one_called(self):
        client = sync_client(lambda **body: reply(content="old"))
        wrapped = self.t.wrap_openai(client)
        client.chat.completions.create = lambda **body: reply(content="new")
        self.t.set_trace_sink(self.sink)
        self.assertEqual(wrapped.chat.completions.create(model="m", messages=[])["choices"][0]["message"]["content"], "new")
        self.assertEqual(self.data()["attributes"]["output"], "new")

    def test_each_call_uses_the_create_callable_from_one_property_read(self):
        for asynchronous in (False, True):
            for sink in (None, self.sink):
                with self.subTest(asynchronous=asynchronous, with_sink=sink is not None):
                    reads, calls = [], []

                    class Completions:
                        @property
                        def create(self):
                            answer = reply()

                            def create_sync(**body):
                                calls.append((create, body))
                                return answer

                            async def create_async(**body):
                                return create_sync(**body)

                            create = create_async if asynchronous else create_sync
                            reads.append((create, answer))
                            return create

                    client = SimpleNamespace(chat=SimpleNamespace(completions=Completions()))
                    wrapped = self.t.wrap_openai(client)
                    reads.clear()
                    self.sink.events.clear()
                    self.t.set_trace_sink(sink)
                    body = {"model": "m", "messages": self.MESSAGES}
                    got = wrapped.chat.completions.create(**body)
                    if asynchronous:
                        got = asyncio.run(got)
                    self.assertEqual(len(reads), 1)
                    create, answer = reads[0]
                    self.assertEqual(calls, [(create, body)])
                    self.assertIs(got, answer)
                    self.assertEqual(len(self.sink.events), int(sink is not None))

    def test_a_create_replaced_by_a_value_that_is_not_callable_is_returned_as_it_is(self):
        completions = SimpleNamespace(create=lambda **body: reply())
        client = SimpleNamespace(api_key=scratch_value(), chat=SimpleNamespace(completions=completions))
        wrapped = self.t.wrap_openai(client)
        completions.create = "disabled"
        self.t.set_trace_sink(self.sink)
        self.assertEqual(wrapped.chat.completions.create, "disabled")
        with self.assertRaises(TypeError):
            wrapped.chat.completions.create(model="m", messages=[])
        self.assertEqual(self.sink.events, [])

    def test_an_answer_that_throws_when_read_is_returned_as_it_is(self):
        class Answer:
            def __getattr__(self, name):
                raise RuntimeError("getattr")

            def __getitem__(self, key):
                raise RuntimeError("getitem")

        answer = Answer()
        client = self.t.wrap_openai(sync_client(lambda **body: answer))
        self.t.set_trace_sink(self.sink)
        self.assertIs(client.chat.completions.create(model="m", messages=[]), answer)
        self.assertEqual(self.data()["status"], "OK")

    def test_a_throwing_sink_cannot_change_the_answer(self):
        class Broken:
            def record(self, event):
                raise RuntimeError("down")

        answer = reply()
        client = self.t.wrap_openai(sync_client(lambda **body: answer))
        self.t.set_trace_sink(Broken())
        self.assertIs(client.chat.completions.create(model="m", messages=[]), answer)

    def test_a_positional_body_is_read_like_keywords(self):
        client = self.t.wrap_openai(sync_client(lambda body=None, **kw: reply()))
        self.t.set_trace_sink(self.sink)
        client.chat.completions.create({"model": "pos", "messages": self.MESSAGES})
        self.assertEqual(self.data()["attributes"]["gen_ai.request.model"], "pos")

    def test_a_positional_custom_mapping_passes_to_the_provider_without_inspection(self):
        class CountingBody(collections.abc.Mapping):
            def __init__(self, **fields):
                self.fields = fields
                self.calls = []

            def __getitem__(self, key):
                self.calls.append("getitem")
                return self.fields[key]

            def __iter__(self):
                self.calls.append("iter")
                return iter(self.fields)

            def __len__(self):
                self.calls.append("len")
                return len(self.fields)

            def get(self, key, default=None):
                self.calls.append("get")
                return super().get(key, default)

            def items(self):
                self.calls.append("items")
                return super().items()

            def keys(self):
                self.calls.append("keys")
                return super().keys()

            def __contains__(self, key):
                self.calls.append("contains")
                return super().__contains__(key)

        received = []
        answer = IterableOnly([chunk("hello")])

        def create(body):
            received.append((body, tuple(body.calls)))
            return answer

        body = CountingBody(model="body-model", messages=self.MESSAGES, stream=True)
        client = self.t.wrap_openai(sync_client(create, api_key=scratch_value()))
        self.t.set_trace_sink(None)
        expected = client.chat.completions.create(body)
        self.t.set_trace_sink(self.sink)
        actual = client.chat.completions.create(body)

        self.assertEqual([calls for _, calls in received], [(), ()])
        for passed, _ in received:
            self.assertIs(passed, body)
        self.assertIs(actual, expected)
        attributes = self.data()["attributes"]
        self.assertEqual(attributes["input"], "[CountingBody]")
        self.assertNotIn("gen_ai.request.model", attributes)

    def test_an_async_client_records_the_same_span_and_returns_the_clients_answer(self):
        answer = reply()

        async def create(**body):
            await asyncio.sleep(0)
            return answer

        client = self.t.wrap_openai(sync_client(create))
        self.t.set_trace_sink(self.sink)

        async def main():
            return await client.chat.completions.create(model="gpt-4o-mini", messages=self.MESSAGES)

        self.assertIs(asyncio.run(main()), answer)
        self.assertEqual(self.data()["attributes"]["output"], "Order A-1042 has shipped.")
        self.assertEqual(self.data()["status"], "OK")

    def test_an_async_failure_records_an_error_span(self):
        async def create(**body):
            raise ConnectionError("down")

        client = self.t.wrap_openai(sync_client(create))
        self.t.set_trace_sink(self.sink)
        with self.assertRaises(ConnectionError):
            asyncio.run(client.chat.completions.create(model="m", messages=[]))
        self.assertEqual((self.data()["status"], self.data()["attributes"]["error.type"]), ("ERROR", "ConnectionError"))

    def test_an_async_call_nests_under_an_async_traced_call(self):
        async def create(**body):
            return reply()

        client = self.t.wrap_openai(sync_client(create))

        @self.t.traced
        async def answer():
            return await client.chat.completions.create(model="m", messages=[])

        self.t.set_trace_sink(self.sink)
        asyncio.run(answer())
        child, parent = (e["data"] for e in self.sink.events)
        self.assertEqual(child["parentSpanId"], parent["spanId"])


class Streaming(TracingCase):
    USAGE = {"prompt_tokens": 9, "completion_tokens": 3}

    def chunks(self):
        return [chunk("Hel"), chunk("lo"), chunk(None, self.USAGE)]

    def test_a_sync_stream_passes_through_chunk_for_chunk_and_the_span_closes_at_the_end(self):
        items = self.chunks()
        client = self.t.wrap_openai(sync_client(lambda **body: stream_of(items)))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        self.assertEqual(self.sink.events, [])
        got = []
        for item in stream:
            got.append(item)
            self.assertEqual(self.sink.events, [])
        self.assertEqual(len(got), 3)
        self.assertTrue(all(a is b for a, b in zip(got, items)))
        data = self.data()
        self.assertEqual(data["status"], "OK")
        self.assertEqual(data["attributes"], {"omega.span.kind": "llm", "gen_ai.operation.name": "chat", "gen_ai.request.model": "m", "input": [],
                                              "gen_ai.usage.input_tokens": 9, "gen_ai.usage.output_tokens": 3, "output": "Hello"})

    def test_stream_next_and_call_use_the_providers_own_operations(self):
        direct = chunk("direct")
        iterated = chunk("iterated")

        class Callable:
            def __call__(bound, *, self, target):
                return self, target

        class Sync(Callable):
            def __next__(self):
                return direct

            def __iter__(self):
                return iter([iterated])

        class Async(Callable):
            async def __anext__(self):
                return direct

            async def __aiter__(self):
                yield iterated

        async def read(stream):
            self.assertIs(await anext(stream), direct)
            self.assertEqual([item async for item in stream], [iterated])

        self.t.set_trace_sink(self.sink)
        for target in (Sync(), Async()):
            client = self.t.wrap_openai(sync_client(lambda **body: target))
            stream = client.chat.completions.create(model="m", messages=[], stream=True)
            with self.subTest(target=type(target), operation="call"):
                self.assertEqual(stream(self="arg one", target="arg two"), ("arg one", "arg two"))
            with self.subTest(target=type(target), operation="iterate"):
                if isinstance(target, Sync):
                    self.assertIs(next(stream), direct)
                    self.assertEqual(list(stream), [iterated])
                else:
                    asyncio.run(read(stream))
                self.assertEqual(self.data()["status"], "OK")

    def test_streams_expose_only_the_providers_collection_and_call_protocols(self):
        items = self.chunks()

        class Sync:
            def __iter__(self):
                return iter(items)

        class Async:
            async def __aiter__(self):
                for item in items:
                    yield item

        class Collection:
            def __len__(self):
                return len(items)

            def __getitem__(self, index):
                return items[index]

        class Operators(Collection):
            def __bool__(self):
                return False

            def __contains__(self, item):
                return item == "available"

            def __call__(self, *, index):
                return items[index]

            def __reversed__(self):
                return iter((items[0],))

        async def collect(stream):
            return [item async for item in stream]

        self.t.set_trace_sink(self.sink)
        for provider in (Sync, Async):
            with self.subTest(provider=provider):
                def wrap(target):
                    client = self.t.wrap_openai(sync_client(lambda **body: target))
                    return client.chat.completions.create(model="m", messages=[], stream=True)

                class Full(Operators, provider):
                    pass

                class Sequence(Collection, provider):
                    pass

                class Unreversible(Collection, provider):
                    __reversed__ = None

                stream = wrap(Full())
                self.assertEqual(len(stream), 3)
                self.assertFalse(bool(stream))
                self.assertIs(stream[1], items[1])
                self.assertIn("available", stream)
                self.assertTrue(callable(stream))
                self.assertIs(stream(index=2), items[2])
                self.assertEqual(list(reversed(stream)), [items[0]])
                before = len(self.sink.events)
                self.assertEqual(list(stream) if provider is Sync else asyncio.run(collect(stream)), items)
                self.assertEqual(len(self.sink.events), before + 1)
                self.assertEqual(self.data()["status"], "OK")

                sequence = wrap(Sequence())
                self.assertTrue(bool(sequence))
                self.assertFalse(callable(sequence))
                self.assertEqual(list(reversed(sequence)), items[::-1])
                unreversible = wrap(Unreversible())
                with self.assertRaises(TypeError):
                    reversed(unreversible)
                plain = wrap(provider())
                self.assertTrue(bool(plain))
                self.assertFalse(callable(plain))
                with self.assertRaises(TypeError):
                    len(plain)
                with self.assertRaises(TypeError):
                    plain[0]
                with self.assertRaises(TypeError):
                    reversed(plain)

    def test_deferred_spans_record_input_as_it_was_at_the_call(self):
        self.t.set_trace_sink(self.sink)
        with self.subTest(kind="chat stream"):
            messages = [{"role": "user", "content": "original"}]
            wrapped = self.t.wrap_openai(sync_client(lambda **body: stream_of(self.chunks())))
            stream = wrapped.chat.completions.create(model="m", messages=messages, stream=True)
            next(stream)
            messages[0]["content"] = "changed"
            list(stream)
            self.assertEqual(self.data()["attributes"]["input"], [{"role": "user", "content": "original"}])

        with self.subTest(kind="async generator"):
            @self.t.traced
            async def records(value):
                yield value["step"]

            async def run():
                value = {"step": "original"}
                source = records(value)
                self.assertEqual(await source.__anext__(), "original")
                value["step"] = "changed"
                await source.aclose()

            asyncio.run(run())
            self.settle()
            self.assertEqual(self.data()["attributes"]["input"], {"value": {"step": "original"}})

    def test_a_stream_without_content_capture_uses_usage_without_reading_text(self):
        reads = []

        class Chunk:
            usage = {"completion_tokens": 3}

            @property
            def choices(self):
                reads.append("read")
                raise LookupError("content unavailable")

        item = Chunk()
        self.t.set_trace_sink(self.sink)
        client = self.t.wrap_openai(sync_client(lambda **body: iter([item])), capture_content=False)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        self.assertEqual(list(stream), [item])
        self.assertEqual(reads, [])
        self.assertEqual(self.data()["attributes"]["gen_ai.usage.output_tokens"], 3)
        self.assertNotIn("input", self.data()["attributes"])
        self.assertNotIn("output", self.data()["attributes"])

    def test_a_future_returning_a_stream_retains_identity_and_records_creation(self):
        self.t.set_trace_sink(self.sink)

        async def run():
            future = asyncio.get_running_loop().create_future()
            client = self.t.wrap_openai(sync_client(lambda **body: future))
            returned = client.chat.completions.create(model="m", messages=[], stream=True)
            self.assertIs(returned, future)
            provider = stream_of(self.chunks())
            future.set_result(provider)
            self.assertIs(await returned, provider)
            self.assertEqual(len(list(provider)), 3)
            await asyncio.sleep(0)

        asyncio.run(run())
        self.settle()
        self.assertEqual(len(self.sink.events), 1)
        self.assertEqual(self.data()["status"], "OK")
        self.assertNotIn("omega.stream.abandoned", self.data()["attributes"])

    def test_a_stream_is_forwarded_to_the_providers_own_object(self):
        class Provider:
            def __init__(self):
                self.response = "http-response"
                self.closed = False
                self.entered = False
                self.items = iter([chunk("Hel"), chunk("lo"), chunk(None, Streaming.USAGE)])

            def __iter__(self):
                return self.items

            def __next__(self):
                return next(self.items)

            def close(self):
                self.closed = True

            def __enter__(self):
                self.entered = True
                return self

            def __exit__(self, *exc):
                self.closed = True

        provider = Provider()
        client = self.t.wrap_openai(sync_client(lambda **body: provider))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        self.assertEqual(stream.response, "http-response")
        with stream as entered:
            self.assertTrue(provider.entered)
            texts = [c.choices[0].delta.content for c in entered]
        self.assertTrue(provider.closed)
        self.assertEqual(texts, ["Hel", "lo", None])
        self.assertEqual(self.data()["status"], "OK")

    def test_leaving_a_with_block_closes_a_read_the_caller_still_holds(self):
        client = self.t.wrap_openai(sync_client(lambda **body: ContextStream(self.chunks())))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        with stream:
            held = iter(stream)
            next(held)
            self.assertEqual(self.sink.events, [])
        self.settle()
        self.assertEqual(len(self.sink.events), 1)
        self.assertEqual(self.data()["attributes"]["omega.stream.abandoned"], True)

    def test_close_from_another_task_ends_the_providers_stream_and_does_not_raise(self):
        class Provider:
            closed = False

            def __aiter__(self):
                return self

            async def __anext__(self):
                await asyncio.sleep(0.02)
                if self.closed:
                    raise StopAsyncIteration
                return chunk("x")

            async def close(self):
                self.closed = True

        provider = Provider()

        async def create(**body):
            return provider

        client = self.t.wrap_openai(sync_client(create))
        self.t.set_trace_sink(self.sink)

        async def main():
            stream = await client.chat.completions.create(model="m", messages=[], stream=True)

            async def consume():
                return [item async for item in stream]

            task = asyncio.ensure_future(consume())
            await asyncio.sleep(0.05)
            await stream.close()
            await asyncio.wait_for(task, 2)

        asyncio.run(main())
        self.assertTrue(provider.closed)
        self.assertEqual(len(self.sink.events), 1)

    def test_next_reads_the_stream_one_chunk_at_a_time(self):
        client = self.t.wrap_openai(sync_client(lambda **body: stream_of(self.chunks())))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        self.assertEqual(next(stream).choices[0].delta.content, "Hel")
        next(stream), next(stream)
        with self.assertRaises(StopIteration):
            next(stream)
        self.assertEqual(self.data()["attributes"]["output"], "Hello")

    def test_a_stream_the_caller_stops_reading_is_recorded_as_abandoned(self):
        client = self.t.wrap_openai(sync_client(lambda **body: ContextStream(self.chunks())))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        with stream:
            for item in stream:
                break
        self.settle()
        self.assertEqual(len(self.sink.events), 1)
        data = self.data()
        self.assertEqual(data["status"], "ERROR")
        self.assertEqual((data["attributes"]["omega.stream.abandoned"], data["attributes"]["error.type"], data["attributes"]["output"]),
                         (True, "stream_abandoned", "Hel"))

    def test_close_stops_a_read_and_records_it_as_abandoned_once(self):
        client = self.t.wrap_openai(sync_client(lambda **body: stream_of(self.chunks())))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        iterator = iter(stream)
        next(iterator)
        stream.close()
        stream.close()
        self.settle()
        self.assertEqual(len(self.sink.events), 1)
        self.assertEqual(self.data()["attributes"]["omega.stream.abandoned"], True)

    def test_a_stream_dropped_mid_read_is_recorded_as_abandoned_once(self):
        client = self.t.wrap_openai(sync_client(lambda **body: stream_of(self.chunks())))
        self.t.set_trace_sink(self.sink)

        def read_one():
            stream = client.chat.completions.create(model="m", messages=[], stream=True)
            iterator = iter(stream)
            next(iterator)

        read_one()
        gc.collect()
        self.settle()
        self.assertEqual(len(self.sink.events), 1)
        self.assertEqual(self.data()["attributes"]["omega.stream.abandoned"], True)

    def test_a_stream_that_is_never_read_is_recorded_as_abandoned_when_it_is_released(self):
        client = self.t.wrap_openai(sync_client(lambda **body: stream_of(self.chunks())))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        del stream
        gc.collect()
        self.settle()
        self.assertEqual(len(self.sink.events), 1)
        self.assertEqual((self.data()["status"], self.data()["attributes"]["omega.stream.abandoned"]), ("ERROR", True))

    def test_a_mock_response_is_returned_as_it_is_and_not_classified_as_a_stream(self):
        import unittest.mock as mock
        for made in (mock.MagicMock, mock.AsyncMock):
            answer = made()
            client = self.t.wrap_openai(sync_client(lambda **body: answer))
            self.t.set_trace_sink(self.sink)
            self.sink.events.clear()
            got = client.chat.completions.create(model="m", messages=[])
            self.assertIs(got, answer, made.__name__)
            self.settle()
            self.assertEqual((len(self.sink.events), self.data()["status"]), (1, "OK"), made.__name__)

    def test_a_never_read_stream_that_is_closed_is_recorded_as_abandoned(self):
        client = self.t.wrap_openai(sync_client(lambda **body: ContextStream(self.chunks())))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        stream.close()
        self.settle()
        self.assertEqual(self.data()["attributes"]["omega.stream.abandoned"], True)

    def test_a_peek_that_is_dropped_and_a_read_that_continues_is_recorded_as_ok(self):
        class Replayable:
            def __init__(self, items):
                self.items = items

            def __iter__(self):
                return iter(self.items)

        chunks = self.chunks()
        client = self.t.wrap_openai(sync_client(lambda **body: Replayable(chunks)))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        peek = iter(stream)
        first = next(peek)
        peek.close()
        del peek
        gc.collect()
        self.assertIs(first, chunks[0])
        self.assertEqual(len(list(stream)), 3)
        self.settle()
        self.assertEqual(len(self.sink.events), 1)
        self.assertEqual(self.data()["status"], "OK")

    def test_a_stream_that_is_its_own_iterator_peeked_by_next_and_continued_is_recorded_as_ok(self):
        client = self.t.wrap_openai(sync_client(lambda **body: stream_of(self.chunks())))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        next(stream)
        self.assertEqual(len(list(stream)), 2)
        self.settle()
        self.assertEqual((len(self.sink.events), self.data()["status"]), (1, "OK"))

    def test_a_stream_that_fails_part_way_records_an_error_and_throws_the_streams_error(self):
        error = ConnectionError("reset")
        client = self.t.wrap_openai(sync_client(lambda **body: stream_of(self.chunks()[:1], then=error)))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        with self.assertRaises(ConnectionError) as caught:
            list(stream)
        self.assertIs(caught.exception, error)
        self.assertEqual(len(self.sink.events), 1)
        self.assertEqual((self.data()["status"], self.data()["attributes"]["error.type"]), ("ERROR", "ConnectionError"))
        self.assertNotIn("omega.stream.abandoned", self.data()["attributes"])

    def test_the_kept_text_is_capped_and_marked(self):
        client = self.t.wrap_openai(sync_client(lambda **body: stream_of([chunk("x" * 600) for _ in range(5)])))
        self.t.set_trace_sink(self.sink)
        list(client.chat.completions.create(model="m", messages=[], stream=True))
        self.assertEqual(self.data()["attributes"]["output"], "x" * 1024 + "…")

    def test_streamed_text_is_masked_before_it_is_cut(self):
        token = ".".join(("eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "c2lnbmF0dXJlc2lnbmF0dXJl"))
        text = "x" * 972 + " " + token + " end"
        client = self.t.wrap_openai(sync_client(lambda **body: iter([chunk(text[:1000]), chunk(text[1000:])])))
        self.t.set_trace_sink(self.sink)
        self.assertEqual("".join(c.choices[0].delta.content for c in client.chat.completions.create(model="m", messages=[], stream=True)), text)
        output = self.data()["attributes"]["output"]
        self.assertNotIn("eyJzdWIiOiIxMjM0NTY3ODkwIn0", output)
        self.assertTrue(output.startswith("x" * 972 + " [redacted]"), output[960:])

    def test_a_chunk_that_throws_when_read_is_passed_on(self):
        class Hostile:
            def __getattr__(self, name):
                raise RuntimeError("getattr")

        items = [Hostile(), chunk("ok")]
        client = self.t.wrap_openai(sync_client(lambda **body: stream_of(items)))
        self.t.set_trace_sink(self.sink)
        got = list(client.chat.completions.create(model="m", messages=[], stream=True))
        self.assertTrue(got[0] is items[0] and got[1] is items[1])
        self.assertEqual(self.data()["attributes"]["output"], "ok")

    def test_an_async_stream_passes_through_and_closes_at_the_end(self):
        items = self.chunks()

        async def create(**body):
            return astream_of(items)

        client = self.t.wrap_openai(sync_client(create))
        self.t.set_trace_sink(self.sink)

        async def main():
            stream = await client.chat.completions.create(model="m", messages=[], stream=True)
            return [item async for item in stream]

        got = asyncio.run(main())
        self.assertTrue(all(a is b for a, b in zip(got, items)))
        self.assertEqual(self.data()["attributes"]["output"], "Hello")
        self.assertEqual(self.data()["attributes"]["gen_ai.usage.input_tokens"], 9)

    def test_an_async_stream_the_caller_stops_reading_is_recorded_as_abandoned(self):
        class Provider:
            def __init__(self):
                self.closed = False
                self.source = astream_of([chunk("Hel"), chunk("lo"), chunk(None, Streaming.USAGE)])

            def __aiter__(self):
                return self.source.__aiter__()

            async def close(self):
                self.closed = True

            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                self.closed = True

        provider = Provider()

        async def create(**body):
            return provider

        client = self.t.wrap_openai(sync_client(create))
        self.t.set_trace_sink(self.sink)

        async def main():
            stream = await client.chat.completions.create(model="m", messages=[], stream=True)
            async with stream:
                async for item in stream:
                    break

        asyncio.run(main())
        self.settle()
        self.assertTrue(provider.closed)
        self.assertEqual(len(self.sink.events), 1)
        self.assertEqual((self.data()["status"], self.data()["attributes"]["omega.stream.abandoned"]), ("ERROR", True))

    def test_an_async_stream_failure_records_an_error(self):
        async def create(**body):
            return astream_of(self.chunks()[:1], then=ConnectionError("reset"))

        client = self.t.wrap_openai(sync_client(create))
        self.t.set_trace_sink(self.sink)

        async def main():
            stream = await client.chat.completions.create(model="m", messages=[], stream=True)
            return [item async for item in stream]

        with self.assertRaises(ConnectionError):
            asyncio.run(main())
        self.assertEqual((self.data()["status"], self.data()["attributes"]["error.type"]), ("ERROR", "ConnectionError"))

    def test_a_streamed_call_nests_under_the_traced_call(self):
        client = self.t.wrap_openai(sync_client(lambda **body: stream_of(self.chunks())))

        @self.t.traced
        def ask():
            return "".join(c.choices[0].delta.content or "" for c in client.chat.completions.create(model="m", messages=[], stream=True))

        self.t.set_trace_sink(self.sink)
        self.assertEqual(ask(), "Hello")
        child, parent = (e["data"] for e in self.sink.events)
        self.assertEqual(child["parentSpanId"], parent["spanId"])

    class _StreamBody(collections.abc.Mapping):
        def __init__(self):
            self.fields = {"model": "m", "messages": []}
            self.reads = []

        def __getitem__(self, key):
            self.reads.append("getitem")
            return self.fields[key]

        def __iter__(self):
            self.reads.append("iter")
            return iter(self.fields)

        def __len__(self):
            self.reads.append("len")
            return len(self.fields)

    def _assert_keyword_stream_span(self):
        self.assertEqual(len(self.sink.events), 1)
        data = self.data()
        self.assertEqual(data["status"], "OK")
        self.assertEqual(data["attributes"], {"omega.span.kind": "llm", "gen_ai.operation.name": "chat", "input": "[_StreamBody]",
                                              "gen_ai.usage.input_tokens": 9, "gen_ai.usage.output_tokens": 3, "output": "Hello"})

    def test_stream_keyword_with_a_positional_mapping_tracks_a_sync_iterable(self):
        body = self._StreamBody()
        items = self.chunks()

        def create(request, *, stream):
            self.assertIs(request, body)
            self.assertIs(stream, True)
            self.assertEqual(request.reads, [])
            return IterableOnly(items)

        client = self.t.wrap_openai(sync_client(create, api_key=scratch_value()))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(body, stream=True)
        self.assertEqual(self.sink.events, [])
        got = []
        for item in stream:
            got.append(item)
            self.assertEqual(self.sink.events, [])
        self.assertEqual(len(got), len(items))
        self.assertTrue(all(actual is expected for actual, expected in zip(got, items)))
        self._assert_keyword_stream_span()

    def test_stream_keyword_with_a_positional_mapping_tracks_an_async_iterable(self):
        body = self._StreamBody()
        items = self.chunks()

        class Provider:
            async def __aiter__(self):
                for item in items:
                    yield item

        async def create(request, *, stream):
            self.assertIs(request, body)
            self.assertIs(stream, True)
            self.assertEqual(request.reads, [])
            return Provider()

        client = self.t.wrap_openai(sync_client(create, api_key=scratch_value()))
        self.t.set_trace_sink(self.sink)

        async def collect():
            stream = await client.chat.completions.create(body, stream=True)
            self.assertEqual(self.sink.events, [])
            got = []
            async for item in stream:
                got.append(item)
                self.assertEqual(self.sink.events, [])
            return got

        got = asyncio.run(collect())
        self.assertEqual(len(got), len(items))
        self.assertTrue(all(actual is expected for actual, expected in zip(got, items)))
        self._assert_keyword_stream_span()

    class _OneShotChoices(collections.abc.Mapping, collections.abc.Iterator):
        def __init__(self, items):
            self.pending = iter(items)

        def __getitem__(self, index):
            if index == 0:
                return next(self)
            raise KeyError(index)

        def __len__(self):
            return self.pending.__length_hint__()

        def __next__(self):
            return next(self.pending)

    def test_a_reply_preserves_one_shot_choices_for_the_caller(self):
        answer = reply()
        items = answer["choices"]
        answer["choices"] = self._OneShotChoices(items)
        client = self.t.wrap_openai(sync_client(lambda **body: answer, api_key=scratch_value()))
        self.t.set_trace_sink(self.sink)
        got = client.chat.completions.create(model="m", messages=[])
        self.assertIs(got, answer)
        self.assertEqual(list(got["choices"]), items)
        data = self.data()
        self.assertEqual(data["status"], "OK")
        self.assertEqual(data["attributes"]["gen_ai.usage.output_tokens"], 6)
        self.assertNotIn("gen_ai.response.finish_reasons", data["attributes"])
        self.assertNotIn("output", data["attributes"])

    def test_a_chunk_preserves_one_shot_choices_for_the_caller(self):
        item = chunk("available to the caller", self.USAGE)
        items = item.choices
        item.choices = self._OneShotChoices(items)
        client = self.t.wrap_openai(sync_client(lambda **body: iter([item, chunk("recorded")]), api_key=scratch_value()))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        got = next(stream)
        self.assertIs(got, item)
        self.assertEqual(list(got.choices), items)
        list(stream)
        data = self.data()
        self.assertEqual(data["status"], "OK")
        self.assertEqual(data["attributes"]["gen_ai.usage.output_tokens"], 3)
        self.assertEqual(data["attributes"]["output"], "recorded")


class Sinks(unittest.TestCase):
    def setUp(self):
        self.t = importlib.import_module("omega_client.tracing")
        self.dir = Path(tempfile.mkdtemp(prefix="omega-tracing-"))
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.addCleanup(self.t.set_trace_sink, None)

    def event(self, n):
        return {"id": f"evt_{n}", "traceId": "t", "runId": "t", "kind": "span.custom", "timestamp": "2026-01-01T00:00:00.000Z", "data": {"n": n}}

    def test_in_memory_sink_keeps_events_in_order(self):
        sink = self.t.InMemoryTraceSink()
        self.t.traced(lambda: 1, name="a")  # not called: no span
        self.assertEqual(sink.events, [])
        self.t.set_trace_sink(sink)
        self.t.traced(lambda: 1, name="a")()
        self.t.traced(lambda: 2, name="b")()
        self.assertEqual([e["data"]["name"] for e in sink.events], ["a", "b"])

    def test_file_sink_writes_a_json_array_with_one_event_per_line(self):
        path = self.dir / "nested" / "spans.json"
        sink = self.t.FileTraceSink(path)
        for n in range(3):
            sink.record(self.event(n))
        text = path.read_text(encoding="utf-8")
        self.assertEqual(text, "[\n" + ",\n".join(json.dumps(self.event(n), separators=(",", ":")) for n in range(3)) + "\n]\n")
        self.assertEqual([e["data"]["n"] for e in json.loads(text)], [0, 1, 2])
        self.assertEqual(sorted(p.name for p in path.parent.iterdir()), ["spans.json"])

    def test_file_sink_accepts_a_string_path_and_keeps_text_as_it_is(self):
        path = self.dir / "s.json"
        event = self.event(1)
        event["data"]["text"] = "héllo — 日本語 \"quoted\"\n"
        self.t.FileTraceSink(str(path)).record(event)
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))[0]["data"]["text"], event["data"]["text"])

    def test_file_sink_appends_to_a_file_another_sink_wrote_and_to_a_compact_array(self):
        path = self.dir / "s.json"
        path.write_text(json.dumps([self.event(0), {"not": "an event"}, self.event(1)]), encoding="utf-8")
        self.t.FileTraceSink(path).record(self.event(2))
        self.assertEqual([e["data"]["n"] for e in json.loads(path.read_text(encoding="utf-8"))], [0, 1, 2])
        self.assertTrue(path.read_text(encoding="utf-8").startswith("[\n"))

    def test_file_sink_keeps_the_complete_lines_when_an_append_was_cut_short(self):
        path = self.dir / "s.json"
        self.t.FileTraceSink(path).record(self.event(0))
        with open(path, "r+b") as handle:
            handle.seek(0, 2)
            size = handle.tell()
            handle.seek(size - 3)
            handle.write(b',\n{"id":"evt_cut","tra')
        self.t.FileTraceSink(path).record(self.event(1))
        self.assertEqual([e["data"]["n"] for e in json.loads(path.read_text(encoding="utf-8"))], [0, 1])

    def test_list_returns_the_events_oldest_first_and_one_trace_on_request(self):
        sink = self.t.FileTraceSink(self.dir / "s.json")
        self.assertEqual(sink.list(), [])
        mine, other = self.event(0), {**self.event(1), "traceId": "other"}
        sink.record(mine), sink.record(other), sink.record(self.event(2))
        self.assertEqual([e["data"]["n"] for e in sink.list()], [0, 1, 2])
        self.assertEqual([e["data"]["n"] for e in sink.list("other")], [1])
        self.assertEqual(sink.list("missing"), [])
        self.assertEqual(self.t.FileTraceSink(self.dir / "s.json").list(), sink.list())

    def test_list_reads_the_complete_lines_of_a_file_cut_short_and_refuses_junk(self):
        path = self.dir / "s.json"
        sink = self.t.FileTraceSink(path)
        sink.record(self.event(0))
        with open(path, "r+b") as handle:
            handle.seek(0, 2)
            handle.seek(handle.tell() - 3)
            handle.write(b',\n{"id":"evt_cut","tra')
        self.assertEqual([e["data"]["n"] for e in sink.list()], [0])
        path.write_text("not json", encoding="utf-8")
        with self.assertRaises(ValueError):
            sink.list()

    def test_file_sink_refuses_a_file_that_is_not_a_trace_array(self):
        path = self.dir / "s.json"
        path.write_text("not json", encoding="utf-8")
        with self.assertRaises(ValueError):
            self.t.FileTraceSink(path).record(self.event(0))
        self.assertEqual(path.read_text(encoding="utf-8"), "not json")

    def test_a_file_that_looks_like_the_layout_but_is_not_valid_is_checked_before_it_is_appended_to(self):
        path = self.dir / "s.json"
        path.write_text('[\n{"id":"a",\n}\n]\n', encoding="utf-8")
        with self.assertRaises(ValueError):
            self.t.FileTraceSink(path).record(self.event(0))
        self.assertEqual(path.read_text(encoding="utf-8"), '[\n{"id":"a",\n}\n]\n')

    def test_entries_that_are_not_events_are_dropped_on_the_first_write_as_the_typescript_sink_does(self):
        path = self.dir / "s.json"
        path.write_text('[\n{"x":1}\n]\n', encoding="utf-8")
        self.t.FileTraceSink(path).record(self.event(0))
        self.assertEqual([e["data"]["n"] for e in json.loads(path.read_text(encoding="utf-8"))], [0])

    def test_a_sink_appends_in_place_over_its_own_writes_and_rereads_after_another_writers(self):
        path = self.dir / "s.json"
        first, second = self.t.FileTraceSink(path), self.t.FileTraceSink(path)
        first.record(self.event(0))
        first.record(self.event(1))
        second.record(self.event(2))
        first.record(self.event(3))
        self.assertEqual([e["data"]["n"] for e in json.loads(path.read_text(encoding="utf-8"))], [0, 1, 2, 3])

    def test_non_finite_numbers_are_written_as_null_and_a_lone_surrogate_as_an_escape(self):
        path = self.dir / "s.json"
        event = self.event(0)
        event["data"] = {"v": float("nan"), "w": [float("inf")], "s": "a\ud800b"}
        sink = self.t.FileTraceSink(path)
        sink.record(event)
        written = json.loads(path.read_text(encoding="utf-8"))[0]["data"]
        self.assertEqual((written["v"], written["w"], written["s"]), (None, [None], "a\ud800b"))
        sink.record(self.event(1))
        self.t.FileTraceSink(path).record(self.event(2))
        self.assertEqual(len(json.loads(path.read_text(encoding="utf-8"))), 3)
        self.assertEqual([p.name for p in self.dir.iterdir()], ["s.json"])

    def test_a_failing_file_sink_cannot_change_a_traced_result(self):
        path = self.dir / "s.json"
        path.write_text("not json", encoding="utf-8")
        self.t.set_trace_sink(self.t.FileTraceSink(path))
        self.assertEqual(self.t.traced(lambda: "fine")(), "fine")

    def test_threads_writing_one_file_lose_no_event(self):
        path = self.dir / "s.json"
        sinks = [self.t.FileTraceSink(path) for _ in range(4)]

        def write(index):
            for n in range(25):
                sinks[index].record(self.event(index * 100 + n))

        threads = [threading.Thread(target=write, args=(i,)) for i in range(4)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        written = sorted(e["data"]["n"] for e in json.loads(path.read_text(encoding="utf-8")))
        self.assertEqual(written, sorted(i * 100 + n for i in range(4) for n in range(25)))
        self.assertFalse((self.dir / "s.json.lock").exists())

    def test_processes_writing_one_file_lose_no_event(self):
        path = self.dir / "s.json"
        code = ("import sys; sys.path.insert(0, sys.argv[1]); from omega_client.tracing import FileTraceSink\n"
                "sink = FileTraceSink(sys.argv[2])\n"
                "for n in range(20): sink.record({'id': f'evt_{sys.argv[3]}_{n}', 'traceId': 't', 'runId': 't', 'kind': 'span.custom', 'timestamp': 'x', 'data': {}})\n")
        procs = [subprocess.Popen([sys.executable, "-I", "-c", code, str(helpers.SRC), str(path), str(i)]) for i in range(3)]
        self.assertEqual([p.wait(timeout=60) for p in procs], [0, 0, 0])
        ids = [e["id"] for e in json.loads(path.read_text(encoding="utf-8"))]
        self.assertEqual(sorted(ids), sorted(f"evt_{i}_{n}" for i in range(3) for n in range(20)))

    def test_an_event_queued_behind_another_process_is_written_at_exit_once_the_lock_frees(self):
        path = self.dir / "s.json"
        lock = Path(f"{path}.lock")
        lock.mkdir()
        (lock / "owner.json").write_text(json.dumps({"pid": os.getpid(), "token": "parent", "createdAt": self.t._iso(self.t._now_ms()), "storePath": str(path)}))
        code = ("import sys, time; sys.path.insert(0, sys.argv[1]); from omega_client.tracing import FileTraceSink\n"
                "started = time.monotonic()\n"
                "FileTraceSink(sys.argv[2]).record({'id': 'evt_child', 'traceId': 't', 'runId': 't', 'kind': 'span.custom', 'timestamp': 'x', 'data': {}})\n"
                "print(round(time.monotonic() - started, 3), flush=True)\n")
        child = subprocess.Popen([sys.executable, "-I", "-c", code, str(helpers.SRC), str(path)], stdout=subprocess.PIPE, text=True)
        returned_in = float(child.stdout.readline())
        self.assertLess(returned_in, 0.5)
        shutil.rmtree(lock)
        self.assertEqual(child.wait(timeout=30), 0)
        child.stdout.close()
        self.assertEqual([e["id"] for e in json.loads(path.read_text(encoding="utf-8"))], ["evt_child"])

    def hold(self, path):
        lock = Path(f"{path}.lock")
        lock.mkdir()
        (lock / "owner.json").write_text(json.dumps({"pid": os.getpid(), "token": "held", "createdAt": self.t._iso(self.t._now_ms()), "storePath": str(path)}))
        return lock

    def test_flush_returns_once_the_writer_has_let_go_of_the_lock(self):
        path = self.dir / "s.json"
        lock = self.hold(path)
        sink = self.t.FileTraceSink(path)
        sink.record(self.event(0))
        release = self.t._release_lock

        def slow_release(lock_path, token):
            time.sleep(0.2)
            release(lock_path, token)

        self.t._release_lock = slow_release
        self.addCleanup(setattr, self.t, "_release_lock", release)
        shutil.rmtree(lock)
        self.assertTrue(sink.flush(5.0))
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ["s.json"])

    def test_record_stays_prompt_while_a_long_queue_drains(self):
        path = self.dir / "s.json"
        lock = self.hold(path)
        sink = self.t.FileTraceSink(path, lock_timeout=60)
        for n in range(20000):
            sink.record(self.event(n))
        shutil.rmtree(lock)
        slowest = 0.0
        for n in range(20):
            started = time.perf_counter()
            sink.record(self.event(20000 + n))
            slowest = max(slowest, time.perf_counter() - started)
        self.assertTrue(sink.flush(60))
        self.assertLess(slowest, 0.25)
        self.assertEqual(len(sink.list()), 20020)

    @unittest.skipUnless(hasattr(os, "fork"), "needs os.fork")
    def test_a_forked_child_does_not_write_the_parents_queued_events(self):
        path = self.dir / "s.json"
        lock = self.hold(path)
        sink = self.t.FileTraceSink(path)
        sink.record(self.event(0))
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", DeprecationWarning)
            pid = os.fork()
        if pid == 0:
            os._exit(0 if sink.flush(0) else 1)
        deadline = time.monotonic() + 10
        while True:
            done, status = os.waitpid(pid, os.WNOHANG)
            if done or time.monotonic() > deadline:
                break
            time.sleep(0.05)
        if not done:
            os.kill(pid, 9)
            os.waitpid(pid, 0)
        self.assertTrue(done, "the forked child hung")
        self.assertEqual(os.waitstatus_to_exitcode(status), 0)
        shutil.rmtree(lock)
        self.assertTrue(sink.flush(5.0))
        self.assertEqual([e["id"] for e in sink.list()], ["evt_0"])

    def test_exit_waits_at_most_lock_timeout_and_reports_the_dropped_events_once_on_stderr(self):
        paths = [self.dir / "a.json", self.dir / "b.json"]
        for path in paths:
            self.hold(path)
        code = ("import sys; sys.path.insert(0, sys.argv[1]); from omega_client.tracing import FileTraceSink\n"
                "sinks = [FileTraceSink(p, lock_timeout=1.0) for p in sys.argv[2:]]\n"
                "for sink in sinks:\n"
                "    for i in range(3):\n"
                "        sink.record({'id': f'evt_{i}', 'traceId': 't', 'runId': 't', 'kind': 'span.custom', 'timestamp': 'x', 'data': {}})\n")
        started = time.monotonic()
        done = subprocess.run([sys.executable, "-I", "-c", code, str(helpers.SRC), *map(str, paths)], capture_output=True, text=True, timeout=60)
        elapsed = time.monotonic() - started
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertLess(elapsed, 2.2, "exit waited longer than lock_timeout")
        self.assertEqual(len(done.stderr.strip().splitlines()), 1, done.stderr)
        self.assertIn("6 trace events", done.stderr)

    def test_a_record_made_while_the_interpreter_exits_does_not_raise(self):
        path = self.dir / "s.json"
        self.hold(path)
        code = ("import sys; sys.path.insert(0, sys.argv[1]); from omega_client.tracing import FileTraceSink\n"
                "sink = FileTraceSink(sys.argv[2], lock_timeout=0.1)\n"
                "import atexit\n"
                "def late():\n"
                "    try:\n"
                "        sink.record({'id': 'late', 'traceId': 't', 'runId': 't', 'kind': 'span.custom', 'timestamp': 'x', 'data': {}})\n"
                "        print('late ok', flush=True)\n"
                "    except BaseException as error:\n"
                "        print('late raised', type(error).__name__, error, flush=True)\n"
                "atexit.register(late)\n")
        done = subprocess.run([sys.executable, "-I", "-c", code, str(helpers.SRC), str(path)], capture_output=True, text=True, timeout=60)
        self.assertIn("late ok", done.stdout, done.stdout + done.stderr)

    def test_a_lock_left_by_a_process_that_is_gone_is_cleared(self):
        path = self.dir / "s.json"
        lock = Path(f"{path}.lock")
        lock.mkdir()
        # A fresh record: only the owner's missing process makes it stale.
        (lock / "owner.json").write_text(json.dumps({"pid": 2**22 + 12345, "token": "dead", "createdAt": self.t._iso(self.t._now_ms()), "storePath": str(path)}))
        self.t.FileTraceSink(path).record(self.event(0))
        self.assertEqual(len(json.loads(path.read_text(encoding="utf-8"))), 1)
        self.assertFalse(lock.exists())

    def test_a_lock_held_by_a_live_process_is_left_alone_and_flush_reports_the_events_still_queued(self):
        path = self.dir / "s.json"
        lock = Path(f"{path}.lock")
        lock.mkdir()
        owner = {"pid": os.getpid(), "token": "mine", "createdAt": self.t._iso(self.t._now_ms()), "storePath": str(path)}
        (lock / "owner.json").write_text(json.dumps(owner))
        sink = self.t.FileTraceSink(path, lock_timeout=0.2)
        sink.record(self.event(0))
        self.assertFalse(sink.flush())
        self.assertEqual(json.loads((lock / "owner.json").read_text()), owner)
        self.assertFalse(path.exists())
        shutil.rmtree(lock)
        self.assertTrue(sink.flush(5.0))


    def test_record_returns_at_once_while_another_process_holds_the_lock_and_the_events_land_in_order_when_it_frees(self):
        path = self.dir / "held.json"
        lock = Path(f"{path}.lock")
        lock.mkdir()
        owner = {"pid": os.getpid(), "token": "other", "createdAt": self.t._iso(self.t._now_ms()), "storePath": str(path)}
        (lock / "owner.json").write_text(json.dumps(owner))
        sink = self.t.FileTraceSink(path, lock_timeout=2.0)
        self.t.set_trace_sink(sink)
        started = time.perf_counter()
        sink.record(self.event(0))
        self.assertEqual(self.t.traced(lambda: "fine", name="call")(), "fine")
        sink.record(self.event(2))
        self.assertLess(time.perf_counter() - started, 0.5)
        self.assertFalse(path.exists())
        self.assertEqual(json.loads((lock / "owner.json").read_text()), owner)
        shutil.rmtree(lock)
        self.assertTrue(sink.flush(5.0))
        events = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual([e["id"] for e in events[:1] + events[2:]], ["evt_0", "evt_2"])
        self.assertEqual(events[1]["data"]["name"], "call")
        sink.record(self.event(3))
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))[-1]["id"], "evt_3")
        self.assertFalse(lock.exists())

NODE_READ = """
import { FileTraceSink } from "@omega/core";
const events = await new FileTraceSink(process.argv[1]).list();
console.log(JSON.stringify(events));
"""


class CrossLanguage(unittest.TestCase):
    """A file written here is read by the built Node packages, and the other way round."""

    @classmethod
    def setUpClass(cls):
        cls.node = shutil.which("node")
        if cls.node is None:
            raise AssertionError("the cross-language cases need Node and the built packages")
        cls.cli = ROOT / "packages/cli/dist/index.js"
        if not cls.cli.exists() or not (ROOT / "packages/core/dist/index.js").exists():
            raise AssertionError("build the packages first: pnpm -r --sort build")

    def setUp(self):
        if hasattr(signal, "setitimer") and threading.current_thread() is threading.main_thread():
            # These cases start Node processes, which take longer than the runner's 15 second per-case alarm under load: their own bound.
            signal.setitimer(signal.ITIMER_REAL, 150)
        self.t = importlib.import_module("omega_client.tracing")
        self.dir = Path(tempfile.mkdtemp(prefix="omega-tracing-x-"))
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.addCleanup(self.t.set_trace_sink, None)
        self.path = self.dir / "spans.json"

    def node_json(self, *args, stdin=None):
        done = subprocess.run([self.node, *args], cwd=ROOT, capture_output=True, text=True, timeout=120, input=stdin)
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout

    def read_with_core(self):
        return json.loads(self.node_json("--input-type=module", "-e", NODE_READ.replace('"@omega/core"', '"./packages/core/dist/index.js"'), str(self.path)))

    def write_run(self):
        client = self.t.wrap_openai(sync_client(lambda **body: reply()))

        @self.t.traced(name="lookup", kind="tool")
        def lookup(order):
            return {"order": order, "status": "shipped", "api_key": "hidden"}

        @self.t.traced(name="answer")
        def answer(question):
            found = lookup("A-1042")
            client.chat.completions.create(model="gpt-4o-mini", messages=[{"role": "user", "content": question}])
            return found["status"]

        self.t.set_trace_sink(self.t.FileTraceSink(self.path))
        self.assertEqual(answer("Where is order A-1042?"), "shipped")

    def test_the_offline_install_lists_both_build_tools_before_the_sdk(self):
        page = ROOT / "docs/public-docs/how-to/observability/trace-your-own-python-functions.md"
        text = page.read_text(encoding="utf-8")
        offline = re.search(r"```bash title=\"Offline source install\"\n([\s\S]*?)\n```", text)
        self.assertIsNotNone(offline, "the offline install has no copyable commands")
        separate = offline[1].splitlines()
        self.assertEqual(separate[0], "python3 -m venv .venv")
        self.assertRegex(separate[1], r"\.venv/bin/python -m pip install --no-index --find-links \"[^\"]+\" setuptools==75\.8\.0 wheel")
        self.assertEqual(separate[2], ".venv/bin/python -m pip install --no-index --no-build-isolation ./sdks/python/omega_client")
        wheelhouse = os.environ.get("OMEGA_TEST_WHEELHOUSE")
        if wheelhouse:
            import shlex

            with tempfile.TemporaryDirectory() as directory:
                checkout = Path(directory)
                shutil.copytree(ROOT / "sdks/python/omega_client", checkout / "sdks/python/omega_client",
                                ignore=shutil.ignore_patterns("__pycache__", "build", "*.egg-info"))
                for line in separate:
                    args = [wheelhouse if word == "/path/to/wheels" else word for word in shlex.split(line)]
                    done = subprocess.run(args, cwd=checkout, capture_output=True, text=True, timeout=60)
                    self.assertEqual(done.returncode, 0, done.stderr)
                installed = subprocess.run([str(checkout / ".venv/bin/python"), "-I", "-c", "import omega_client"],
                                           cwd=checkout, capture_output=True, text=True, timeout=10)
                self.assertEqual(installed.returncode, 0, installed.stderr)

    def test_the_core_reader_lists_the_events_with_their_nesting_and_names(self):
        self.write_run()
        events = self.read_with_core()
        self.assertEqual([e["data"]["name"] for e in events], ["lookup", "openai.chat.completions.create", "answer"])
        lookup, generation, answer = (e["data"] for e in events)
        self.assertEqual((lookup["parentSpanId"], generation["parentSpanId"]), (answer["spanId"], answer["spanId"]))
        self.assertEqual(len({e["traceId"] for e in events}), 1)
        self.assertEqual(lookup["attributes"]["output"]["api_key"], "[redacted]")
        self.assertEqual(generation["attributes"]["gen_ai.usage.input_tokens"], 18)
        self.assertEqual(events, json.loads(self.path.read_text(encoding="utf-8")))

    def test_the_fields_omega_trace_reads_are_set_and_each_parent_names_an_event_in_the_file(self):
        self.write_run()
        events = json.loads(self.path.read_text(encoding="utf-8"))
        by_span = {span_id_of(e["id"]): e for e in events}
        for event in events:
            data = event["data"]
            self.assertIn(data["status"], ("OK", "ERROR"))
            self.assertTrue(data["startTime"] and data["endTime"], data)
            self.assertEqual(data["spanId"], span_id_of(event["id"]))
            if "parentSpanId" in data:
                self.assertRegex(data["parentSpanId"], r"^span_[0-9a-f]{8}$")
                self.assertIn(data["parentSpanId"], by_span)
        self.assertEqual(sum("parentSpanId" not in e["data"] for e in events), 1)
        # The core reader agrees on the ids it derives from the event ids.
        self.assertEqual([e["data"]["spanId"] for e in self.read_with_core()], [e["data"]["spanId"] for e in events])

    def test_omega_trace_get_shows_the_run(self):
        self.write_run()
        trace_id = json.loads(self.path.read_text(encoding="utf-8"))[0]["traceId"]
        shown = self.node_json(str(self.cli), "trace", "get", trace_id, "--trace-file", str(self.path), "--json")
        self.assertIn("answer", shown)
        self.assertIn("lookup", shown)
        listed = self.node_json(str(self.cli), "trace", "list", "--trace-file", str(self.path), "--json")
        self.assertIn(trace_id, listed)

    def test_omega_trace_export_returns_the_events_as_written(self):
        self.write_run()
        events = json.loads(self.path.read_text(encoding="utf-8"))
        exported = self.node_json(str(self.cli), "trace", "export", "--trace-file", str(self.path), "--trace-id", events[0]["traceId"], "--format", "jsonl")
        self.assertEqual([json.loads(line) for line in exported.splitlines()], events)

    def test_a_node_sink_appends_to_the_file_this_sink_wrote_and_this_sink_appends_to_the_nodes(self):
        self.write_run()
        append = ("import { FileTraceSink, traceEvent } from './packages/core/dist/index.js';\n"
                  "await new FileTraceSink(process.argv[1]).record(traceEvent('trace_node', 'trace_node', 'span.custom', { name: 'from-node', spanId: 'span_00000001', status: 'OK', attributes: {} }));\n")
        self.node_json("--input-type=module", "-e", append, str(self.path))
        self.t.FileTraceSink(self.path).record(
            {"id": "evt_py", "traceId": "trace_py", "runId": "trace_py", "kind": "span.custom", "timestamp": "2026-01-01T00:00:00.000Z", "data": {"name": "from-python"}})
        names = [e["data"]["name"] for e in self.read_with_core()]
        self.assertEqual(names, ["lookup", "openai.chat.completions.create", "answer", "from-node", "from-python"])

    def test_the_span_id_is_the_one_the_core_exporter_gives_the_event(self):
        self.write_run()
        events = json.loads(self.path.read_text(encoding="utf-8"))
        script = ("import { readFileSync } from 'node:fs';\n"
                  "import { toOpenTelemetryGenAISpans } from './packages/core/dist/index.js';\n"
                  "const events = JSON.parse(readFileSync(process.argv[1], 'utf8'));\n"
                  "console.log(JSON.stringify(toOpenTelemetryGenAISpans(events).map((s) => [s.name, s.spanId, s.parentSpanId ?? null])));\n")
        spans = json.loads(self.node_json("--input-type=module", "-e", script, str(self.path)))
        by_name = {name: (span_id, parent) for name, span_id, parent in spans}
        for event in events:
            self.assertEqual(by_name[event["data"]["name"]][0], event["data"]["spanId"])
            self.assertEqual(event["data"]["spanId"], span_id_of(event["id"]))
        for child in ("lookup", "openai.chat.completions.create"):
            self.assertEqual(by_name[child][1], by_name["answer"][0])
        # The exporter hangs a trace's top-level spans under the run's own span, named from the run id.
        self.assertEqual(by_name["answer"][1], span_id_of(events[0]["runId"]))


SRC = str(Path(__file__).resolve().parents[1] / "src")


def run_python(code, timeout):
    """Runs ``code`` in a fresh interpreter that imports this checkout's omega_client; None when it does not finish in time."""
    try:
        done = subprocess.run([sys.executable, "-B", "-I", "-c", f"import sys; sys.path.insert(0, {SRC!r})\n" + code], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return None
    return done


class Robustness(TracingCase):
    """A dropped awaitable records off the finalizer's stack, stand-ins behave as their targets, masking is bounded per
    span, more secret shapes are masked, a sink's BaseException is contained and token-detail counts are kept."""

    def test_a_fork_keeps_open_generators_and_streams_with_their_owner(self):
        if not hasattr(os, "fork"):
            self.skipTest("requires os.fork")
        code = (
            "import gc, json, os, sys, warnings\n"
            "from types import SimpleNamespace\n"
            "from omega_client import FileTraceSink, traced, set_trace_sink, wrap_openai\n"
            "warnings.filterwarnings('ignore', category=DeprecationWarning, message='.*fork.*')\n"
            "sink = FileTraceSink(sys.argv[1]); set_trace_sink(sink); gc.disable()\n"
            "@traced\n"
            "def values():\n"
            "    yield 1\n"
            "    yield 2\n"
            "def create(**body):\n"
            "    return iter(({}, {}))\n"
            "client = wrap_openai(SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create))))\n"
            "generator = values(); next(generator)\n"
            "stream = client.chat.completions.create(model='model', messages=[], stream=True); next(stream)\n"
            "child = os.fork()\n"
            "if child == 0:\n"
            "    del generator, stream\n"
            "    gc.collect()\n"
            "    os._exit(0 if sink.flush() else 1)\n"
            "assert os.waitpid(child, 0)[1] == 0\n"
            "list(generator); list(stream)\n"
            "assert sink.flush()\n"
            "print(json.dumps([[e['data']['name'], e['data']['status']] for e in sink.list()]))\n"
        )
        with tempfile.TemporaryDirectory() as path:
            args = f"import sys\nsys.argv.append({str(Path(path) / 'spans.json')!r})\n"
            done = run_python(args + code, timeout=20)
        self.assertIsNotNone(done, "child did not exit")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(done.stdout), [["values", "OK"], ["openai.chat.completions.create", "OK"]])

    def test_an_awaitable_collected_after_fork_is_recorded_only_by_its_owner(self):
        if not hasattr(os, "fork"):
            self.skipTest("requires os.fork")
        code = (
            "import gc, json, os, sys, warnings\n"
            "from omega_client import FileTraceSink, traced, set_trace_sink\n"
            "warnings.filterwarnings('ignore', category=DeprecationWarning, message='.*fork.*')\n"
            "sink = FileTraceSink(sys.argv[1]); set_trace_sink(sink); gc.disable()\n"
            "class Awaitable:\n"
            "    def __await__(self):\n"
            "        return iter(())\n"
            "def drop():\n"
            "    value = Awaitable()\n"
            "    value.pending = traced(lambda: value, name='pending')()\n"
            "drop()\n"
            "child = os.fork()\n"
            "gc.collect()\n"
            "if not sink.flush():\n"
            "    raise RuntimeError('drain failed')\n"
            "if child == 0:\n"
            "    os._exit(0)\n"
            "assert os.waitpid(child, 0)[1] == 0\n"
            "print(json.dumps([event['data']['name'] for event in sink.list()]))\n"
        )
        with tempfile.TemporaryDirectory() as path:
            args = f"import sys\nsys.argv.append({str(Path(path) / 'spans.json')!r})\n"
            done = run_python(args + code, timeout=20)
        self.assertIsNotNone(done, "child did not exit")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(done.stdout), ["pending"])

    def test_a_dropped_awaitable_collected_while_a_file_sink_records_does_not_hang(self):
        code = (
            "import gc, json, os, tempfile, warnings\n"
            "warnings.simplefilter('ignore')\n"
            "from omega_client import FileTraceSink, set_trace_sink, traced\n"
            "path = os.path.join(tempfile.mkdtemp(), 'spans.json')\n"
            "sink = FileTraceSink(path)\n"
            "set_trace_sink(sink)\n"
            "async def work():\n    return 1\n"
            "make = traced(lambda: work(), name='make')\n"
            "plain = traced(lambda i: i, name='plain')\n"
            "gc.set_threshold(50, 1, 1)\n"
            "for i in range(200):\n"
            "    holder = {}\n    holder['self'] = holder\n    holder['aw'] = make()\n    del holder\n    plain(i)\n"
            "gc.collect()\n"
            "print(sink.flush(10))\n"
            "names = [e['data']['name'] for e in sink.list()]\n"
            "print(json.dumps([names.count('plain'), names.count('make')], separators=(',', ':')))\n")
        done = run_python(code, timeout=60)
        self.assertIsNotNone(done, "the loop hung: a finalizer recorded into the sink while the sink held its lock")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.split(), ["True", "[200,200]"])

    LOCKED_SINK = (
        "import gc, threading, warnings\n"
        "warnings.simplefilter('ignore')\n"
        "from omega_client import set_trace_sink, traced, wrap_openai\n"
        "class LockedSink:\n"
        "    def __init__(self):\n        self.lock = threading.Lock()\n        self.names = []\n"
        "    def record(self, event):\n"
        "        with self.lock:\n"
        "            junk = [[] for i in range(80)]\n            gc.collect()\n"
        "            self.names.append(event['data']['name'])\n"
        "sink = LockedSink()\n"
        "set_trace_sink(sink)\n"
        "plain = traced(lambda i: i, name='plain')\n"
        "gc.set_threshold(50, 1, 1)\n")

    def test_an_abandoned_traced_generator_collected_while_a_plain_lock_sink_records_does_not_hang(self):
        code = self.LOCKED_SINK + (
            "@traced(name='locked gen')\n"
            "def count():\n    yield 1\n    yield 2\n"
            "for i in range(300):\n"
            "    holder = {}\n    holder['self'] = holder\n    holder['gen'] = count()\n    next(holder['gen'])\n    del holder\n    plain(i)\n"
            "gc.collect()\n"
            "from omega_client.tracing import _wait_deferred\nprint(_wait_deferred(20))\n"
            "print(sink.names.count('plain'), sink.names.count('locked gen'))\n")
        done = run_python(code, timeout=30)
        self.assertIsNotNone(done, "the loop hung: a generator's finalizer recorded into the sink while the sink held its lock")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.split(), ["True", "300", "300"])

    def test_an_abandoned_sync_stream_collected_while_a_plain_lock_sink_records_does_not_hang(self):
        code = self.LOCKED_SINK + (
            "from types import SimpleNamespace\n"
            "def chunks():\n    yield {'choices': [{'delta': {'content': 'a'}}]}\n    yield {'choices': [{'delta': {'content': 'b'}}]}\n"
            "class Replayable:\n    def __iter__(self):\n        return chunks()\n"
            "client = wrap_openai(SimpleNamespace(api_key='k', chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **b: Replayable()))))\n"
            "for i in range(300):\n"
            "    holder = {}\n    holder['self'] = holder\n    holder['s'] = client.chat.completions.create(model='m', messages=[], stream=True)\n"
            "    holder['it'] = iter(holder['s'])\n    next(holder['it'])\n    del holder\n    plain(i)\n"
            "gc.collect()\n"
            "from omega_client.tracing import _wait_deferred\nprint(_wait_deferred(20))\n"
            "print(sink.names.count('plain'), sum(n != 'plain' for n in sink.names))\n")
        done = run_python(code, timeout=30)
        self.assertIsNotNone(done, "the loop hung: a stream's finalizer recorded into the sink while the sink held its lock")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.split(), ["True", "300", "300"])

    def test_a_done_future_whose_loop_is_closed_is_returned_and_recorded_from_its_state(self):
        loop = asyncio.new_event_loop()
        done_ok, done_failed = loop.create_future(), loop.create_future()
        done_ok.set_result("ready")
        done_failed.set_exception(ValueError("boom"))
        done_failed.exception()
        loop.close()
        by = {"ok": done_ok, "failed": done_failed}
        make = self.t.traced(lambda which: by[which], name="make")
        self.t.set_trace_sink(self.sink)
        self.assertIs(make("ok"), done_ok)
        self.assertIs(make("failed"), done_failed)
        ok, failed = (e["data"] for e in self.sink.events)
        self.assertEqual((ok["status"], failed["status"]), ("OK", "ERROR"))
        self.assertEqual(failed["attributes"]["error.type"], "ValueError")

    def test_total_cached_and_reasoning_token_counts_are_recorded(self):
        usage = {"prompt_tokens": 18, "completion_tokens": 6, "total_tokens": 24, "prompt_tokens_details": {"cached_tokens": 4},
                 "completion_tokens_details": {"reasoning_tokens": 2}}
        client = self.t.wrap_openai(sync_client(lambda **body: {**reply(), "usage": usage}))
        self.t.set_trace_sink(self.sink)
        client.chat.completions.create(model="m", messages=[])
        attributes = self.data()["attributes"]
        self.assertEqual((attributes["gen_ai.usage.input_tokens"], attributes["gen_ai.usage.output_tokens"], attributes["gen_ai.usage.total_tokens"],
                          attributes["gen_ai.usage.cache_read.input_tokens"], attributes["gen_ai.usage.reasoning.output_tokens"]), (18, 6, 24, 4, 2))

    def test_a_span_deferred_on_a_custom_sink_is_recorded_before_exit(self):
        code = ("import time\n"
                "from omega_client import set_trace_sink, traced\n"
                "class Slow:\n"
                "    def record(self, event):\n        time.sleep(0.3)\n        print('recorded', event['data']['name'], flush=True)\n"
                "set_trace_sink(Slow())\n"
                "@traced(name='g')\n"
                "def g():\n    yield 1\n    yield 2\n"
                "x = g(); next(x); del x\n")
        done = run_python(code, timeout=30)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("recorded g", done.stdout)

    def test_an_abandoned_async_generator_finalized_without_a_loop_records_off_the_finalizer_stack(self):
        code = ("import gc, threading\n"
                "from omega_client import set_trace_sink, traced\n"
                "class Locked:\n"
                "    def __init__(self):\n        self.lock = threading.Lock()\n        self.names = []\n"
                "    def record(self, event):\n        with self.lock:\n            self.names.append(event['data']['name'])\n"
                "sink = Locked()\n"
                "set_trace_sink(sink)\n"
                "@traced(name='agen')\n"
                "async def agen():\n    yield 1\n    yield 2\n"
                "g = agen()\n"
                "try:\n    g.__anext__().send(None)\nexcept StopIteration:\n    pass\n"
                "with sink.lock:\n    del g\n    gc.collect()\n"
                "from omega_client.tracing import _wait_deferred\n"
                "print(_wait_deferred(10), sink.names)\n")
        done = run_python(code, timeout=20)
        self.assertIsNotNone(done, "the finalizer recorded into the sink while the sink held its lock")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("['agen']", done.stdout)

    def test_a_suspended_awaitable_records_close_off_its_finalizer_stack(self):
        lock = threading.Lock()
        attempts = []

        class Sink:
            def record(self, event):
                acquired = lock.acquire(blocking=False)
                attempts.append((threading.get_ident(), acquired, event["data"]["status"]))
                if acquired:
                    lock.release()

        class Pause:
            def __await__(self):
                yield "paused"

        async def pending():
            await Pause()

        @self.t.traced
        def make():
            return pending()

        self.t.set_trace_sink(Sink())
        with lock:
            value = make()
            self.assertEqual(value.send(None), "paused")
            reference = weakref.ref(value)
            del value
            gc.collect()
            self.assertIsNone(reference())
        self.settle()
        self.assertEqual(len(attempts), 1)
        self.assertNotEqual(attempts[0][0], threading.get_ident())
        self.assertEqual(attempts[0][2], "ERROR")

    def test_a_dropped_awaitable_records_on_another_stack_than_the_finalizer(self):
        state = threading.local()
        reentered = []

        class Guarded:
            def __init__(self):
                self.events = []

            def record(self, event):
                if getattr(state, "inside", False):
                    reentered.append(event["data"]["name"])
                state.inside = True
                try:
                    self.events.append(event)
                    if event["data"]["name"] == "first":
                        gc.collect()  # a collection while this sink records
                finally:
                    state.inside = False

        sink = Guarded()
        make = self.t.traced(lambda: Ticket(), name="dropped")
        self.t.set_trace_sink(sink)
        holder = {}
        holder["self"] = holder
        holder["aw"] = make()
        del holder
        self.t.traced(lambda: 1, name="first")()
        self.assertTrue(wait_for(lambda: any(e["data"]["name"] == "dropped" for e in sink.events)))
        self.assertEqual(reentered, [])
        dropped = [e for e in sink.events if e["data"]["name"] == "dropped"][0]["data"]
        self.assertEqual((dropped["status"], dropped["attributes"]["error.type"]), ("ERROR", "not_awaited"))

    def test_a_file_sink_record_reentered_on_the_same_thread_queues_instead_of_hanging(self):
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory, True)
        sink = self.t.FileTraceSink(os.path.join(directory, "spans.json"))
        own_write = sink._write
        nested = {"id": "evt_nested", "traceId": "trace_x", "runId": "trace_x", "kind": "span.custom", "timestamp": "2026-01-01T00:00:00.000Z", "data": {}}
        calls = []

        def write(event, line):
            calls.append(event["id"])
            if len(calls) == 1:
                sink.record(nested)  # as a finalizer that runs during this write would
            own_write(event, line)

        sink._write = write
        outer = dict(nested, id="evt_outer")
        worker = threading.Thread(target=sink.record, args=(outer,), daemon=True)
        worker.start()
        worker.join(5)
        self.assertFalse(worker.is_alive(), "record re-entered on its own thread waited on its own lock")
        self.assertTrue(sink.flush(5))
        self.assertEqual([e["id"] for e in sink.list()], ["evt_outer", "evt_nested"])

    def test_a_stand_in_compares_hashes_weakrefs_copies_and_pickles_as_its_target(self):
        target = Ticket(9)
        stand_in = self.t.traced(lambda: target, name="ticket")
        self.t.set_trace_sink(self.sink)
        made = stand_in()
        self.assertIsNot(made, target)
        self.assertEqual(made, target)
        self.assertEqual(hash(made), hash(target))
        self.assertIsNotNone(weakref.ref(made)())
        copied = copy.copy(made)
        self.assertIs(type(copied), Ticket)
        self.assertEqual(copied.number, 9)
        self.assertEqual(copy.deepcopy(made).number, 9)
        restored = pickle.loads(pickle.dumps(made))
        self.assertIs(type(restored), Ticket)
        self.assertEqual(restored.number, 9)
        self.assertEqual(asyncio.run(_await(made)), 9)

    def test_a_traced_stream_keeps_the_providers_iterator_identity_and_protocols(self):
        own = SelfIterating(self.chunk_items())
        client = self.t.wrap_openai(sync_client(lambda **body: own))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        self.assertIs(iter(stream), stream)
        self.assertEqual(stream, own)
        self.assertEqual(hash(stream), hash(own))
        self.assertIsNotNone(weakref.ref(stream)())
        first = next(stream)
        self.assertEqual(first.choices[0].delta.content, "Order ")
        self.assertEqual([item.choices[0].delta.content for item in stream], ["shipped."])
        self.assertEqual((self.data()["status"], self.data()["attributes"]["output"]), ("OK", "Order shipped."))

        plain = self.t.wrap_openai(sync_client(lambda **body: IterableOnly(self.chunk_items())))
        other = plain.chat.completions.create(model="m", messages=[], stream=True)
        with self.assertRaises(TypeError) as untraced:
            next(IterableOnly([]))
        with self.assertRaises(TypeError) as traced_error:
            next(other)
        self.assertEqual(str(traced_error.exception), str(untraced.exception))
        with self.assertRaises(TypeError):
            with other:
                pass

    def test_a_traced_stream_enter_returns_what_the_provider_enter_returns(self):
        marker = object()

        class Entering(SelfIterating):
            def __enter__(self):
                return marker

            def __exit__(self, *exc):
                return False

        client = self.t.wrap_openai(sync_client(lambda **body: Entering(self.chunk_items())))
        self.t.set_trace_sink(self.sink)
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        with stream as entered:
            self.assertIs(entered, marker)

    def chunk_items(self):
        return [chunk("Order "), chunk("shipped.")]

    def test_snapshot_stops_visiting_when_a_span_budget_is_spent(self):
        from unittest.mock import patch

        key_visits = []
        key_text = self.t._key_text

        def counted(key):
            key_visits.append(None)
            return key_text(key)

        wide_text = "x " * 6000
        flat = {f"k{i}": wide_text for i in range(100_000)}
        nested = {f"row{i}": dict.fromkeys(range(256), wide_text) for i in range(256)}
        self.t.set_trace_sink(self.sink)
        traced = self.t.traced(lambda value: 1)
        with patch.object(self.t, "_key_text", counted):
            for name, value in (("flat", flat), ("nested", nested)):
                with self.subTest(name=name):
                    key_visits.clear()
                    self.assertEqual(traced(value), 1)
                    self.assertLessEqual(len(key_visits), 12, f"{name} snapshot walked unused keys")
                    self.assertIn(self.t._SPAN_WITHHELD, json.dumps(self.data()["attributes"]["input"]))

    def test_masking_is_bounded_per_span(self):
        code = (
            "import json, time\n"
            "from omega_client import InMemoryTraceSink, set_trace_sink, traced\n"
            "sink = InMemoryTraceSink(); set_trace_sink(sink)\n"
            "text = 'a1 ' * 5333\n"
            "wide = [[text] * 32 for _ in range(32)]\n"
            "deep = [[[text] * 32 for _ in range(32)] for _ in range(32)]\n"
            "echo = traced(lambda value: None, name='echo')\n"
            "echo('warm')\n"
            "times = []\n"
            "for value in (wide, deep):\n"
            "    started = time.process_time(); echo(value); times.append(time.process_time() - started)\n"
            "print(json.dumps({'times': times, 'text': json.dumps(sink.events[-1]['data']['attributes'])}))\n")
        done = run_python(code, timeout=20)
        self.assertIsNotNone(done, "masking one span's values took over 20 seconds")
        self.assertEqual(done.returncode, 0, done.stderr)
        result = json.loads(done.stdout)
        for seconds in result["times"]:
            self.assertLess(seconds, 0.5)  # CPU seconds, so a loaded machine does not fail it
        self.assertIn("[withheld: span text over 16384 characters]", result["text"])

    def test_a_key_glued_to_a_letter_or_digit_is_masked(self):
        key = scratch_value("sk-proj-")
        self.t.set_trace_sink(self.sink)
        self.t.traced(lambda text: text, name="glued")(f"id:x{key} and 7{key}")
        self.assertNotIn(key, json.dumps(self.sink.events))

    def test_url_encoded_header_and_key_text_is_masked(self):
        token, key = scratch_value(), scratch_value("sk-")
        texts = [f"Authorization%3A%20Bearer%20{token}", f"key%3D{key}", f"Authorization%253A%2520Bearer%2520{token}", f"key%253D{key}",
                 f"https://example.test/cb?next=%2Fv1%3Fapi_key%3D{token}"]
        self.t.set_trace_sink(self.sink)
        for text in texts:
            self.t.traced(lambda value: value, name="encoded")(text)
        recorded = json.dumps(self.sink.events)
        self.assertNotIn(token, recorded)
        self.assertNotIn(key, recorded)

    def test_auth_signature_and_otp_fields_are_masked_and_author_is_not(self):
        value = scratch_value()
        self.t.set_trace_sink(self.sink)
        self.t.traced(lambda payload: None, name="fields")({"auth": value, "signature": value, "x-hub-signature": value, "otp": "482913",
                                                           "totp": "771204", "author": "Ann"})
        self.assertEqual(self.data()["attributes"]["input"]["payload"],
                         {"auth": "[redacted]", "signature": "[redacted]", "x-hub-signature": "[redacted]", "otp": "[redacted]",
                          "totp": "[redacted]", "author": "Ann"})

    def test_a_wrapped_clients_key_is_masked_for_the_clients_lifetime(self):
        key = scratch_value("team-")
        first = self.t.wrap_openai(sync_client(lambda **body: reply(), api_key=key))
        for _ in range(70):
            self.t.wrap_openai(sync_client(lambda **body: reply(), api_key=scratch_value("other-")))

        def call():
            raise ValueError(f"the upstream refused {key}")

        self.t.set_trace_sink(self.sink)
        with self.assertRaises(ValueError):
            self.t.traced(call, name="call")()
        self.assertNotIn(key, json.dumps(self.sink.events))
        self.assertNotIn("error.message", self.data()["attributes"])
        del first

    def test_a_sink_raising_a_base_exception_does_not_replace_the_calls_outcome(self):
        class Custom(BaseException):
            pass

        for raised in (GeneratorExit(), asyncio.CancelledError(), Custom()):
            class Raising:
                def record(self, event, raised=raised):
                    raise raised

            self.t.set_trace_sink(Raising())
            self.assertEqual(self.t.traced(lambda: 5, name="ok")(), 5)
            with self.assertRaises(ValueError):
                self.t.traced(lambda: (_ for _ in ()).throw(ValueError("own")), name="fails")()

            async def answer():
                return 6

            self.assertEqual(asyncio.run(self.t.traced(answer)()), 6)

    def test_a_sink_raising_keyboard_interrupt_or_system_exit_propagates(self):
        for raised in (KeyboardInterrupt, SystemExit):
            class Raising:
                def record(self, event, raised=raised):
                    raise raised()

            self.t.set_trace_sink(Raising())
            with self.assertRaises(raised):
                self.t.traced(lambda: 5, name="ok")()

    def test_token_detail_counts_are_kept(self):
        self.t.set_trace_sink(self.sink)
        usage = {"prompt_tokens": 18, "completion_tokens_details": {"reasoning_tokens": 12, "note": "x"},
                 "prompt_tokens_details": SimpleNamespace(cached_tokens=3, audio_tokens=0)}
        self.t.traced(lambda: {"usage": usage}, name="usage")()
        self.assertEqual(self.data()["attributes"]["output"]["usage"],
                         {"prompt_tokens": 18, "completion_tokens_details": {"reasoning_tokens": 12, "note": "[redacted]"},
                          "prompt_tokens_details": {"cached_tokens": 3, "audio_tokens": 0}})

    def test_a_wrapped_client_keeps_its_own_identity_equality_and_hash(self):
        @dataclasses.dataclass
        class Client:
            api_key: str
            chat: object

        raw = Client(scratch_value("team-"), SimpleNamespace(completions=SimpleNamespace(create=lambda **body: reply())))
        wrapped = self.t.wrap_openai(raw)
        self.assertEqual({wrapped: 1}[wrapped], 1)
        self.assertEqual(wrapped, wrapped)
        self.assertFalse(wrapped == raw)

    def test_provider_keys_are_masked_before_a_word_suffix(self):
        aws_body = "7" + "".join(random.SystemRandom().choice("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") for _ in range(15))
        hex_body = "a7" + "".join(random.SystemRandom().choice("0123456789abcdef") for _ in range(30))
        keys = ["AK" + "IA" + aws_body, "e2" + "b_" + hex_body, "dt" + "n_" + hex_body]
        self.t.set_trace_sink(self.sink)
        traced = self.t.traced(lambda text: None)
        for index, key in enumerate(keys):
            for prefix in ("", "itemX"):
                traced(f"{prefix}{key}Zsuffix")
                text = self.data()["attributes"]["input"]["text"]
                self.assertTrue(text == f"{prefix}[redacted]Zsuffix", f"shape {index}, prefix={bool(prefix)}")

    def test_glued_hex_keys_are_masked(self):
        hex_body = "".join(random.SystemRandom().choice("0123456789abcdef") for _ in range(32))
        self.t.set_trace_sink(self.sink)
        self.t.traced(lambda text: text, name="hex")(f"id:xe2b_{hex_body} iddtn_{hex_body}")
        self.assertNotIn(hex_body, json.dumps(self.sink.events))

    def test_an_async_stream_without_aiter_raises_type_error_as_the_provider_does(self):
        class NextOnly:
            async def __anext__(self):
                raise StopAsyncIteration

        client = self.t.wrap_openai(sync_client(lambda **body: NextOnly()))
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        with self.assertRaises(TypeError):
            aiter(stream)

    def test_a_rewrapped_client_with_a_rotated_key_masks_both_keys(self):
        old, new = scratch_value("team-"), scratch_value("team-")
        raw = SimpleNamespace(api_key=old, chat=SimpleNamespace(completions=SimpleNamespace(create=lambda **body: reply())))
        first = self.t.wrap_openai(raw)
        raw.api_key = new
        second = self.t.wrap_openai(raw)
        self.t.set_trace_sink(self.sink)
        self.t.traced(lambda text: text, name="keys")(f"{old} {new}")
        recorded = json.dumps(self.sink.events)
        self.assertNotIn(old, recorded)
        self.assertNotIn(new, recorded)
        del first, second

    def test_the_deferred_span_guard_is_fresh_after_a_fork_and_not_waited_on(self):
        guard = self.t._deferred_guard
        guard.acquire()
        try:
            started = threading.Thread(target=self.t._ensure_drainer, daemon=True)
            started.start()
            started.join(2)
            self.assertFalse(started.is_alive(), "_ensure_drainer waited on a guard another caller holds")
            self.t._reset_after_fork()
            self.assertFalse(self.t._deferred_guard.locked())
        finally:
            guard.release()

    def test_sync_function_returns_its_result_when_span_setup_raises(self):
        from unittest.mock import patch

        argument, result = object(), object()
        calls = []

        @self.t.traced
        def work(value, *, count):
            calls.append((value, count))
            return result

        self.t.set_trace_sink(self.sink)
        for internal in ("_Open", "_capture_input"):
            with self.subTest(internal=internal), patch.object(self.t, internal, side_effect=RuntimeError):
                calls.clear()
                try:
                    self.assertIs(work(argument, count=3), result)
                finally:
                    self.assertEqual(calls, [(argument, 3)])
                self.assertEqual(self.sink.events, [])

    def test_async_function_raises_its_error_when_span_setup_raises(self):
        from unittest.mock import patch

        argument, error = object(), ValueError("function error")
        calls = []

        @self.t.traced
        async def work(value, *, count):
            calls.append((value, count))
            await asyncio.sleep(0)
            raise error

        self.t.set_trace_sink(self.sink)
        for internal in ("_Open", "_capture_input"):
            with self.subTest(internal=internal), patch.object(self.t, internal, side_effect=MemoryError):
                calls.clear()
                task = work(argument, count=3)
                self.assertEqual(calls, [])
                try:
                    with self.assertRaises(ValueError) as raised:
                        asyncio.run(task)
                    self.assertIs(raised.exception, error)
                finally:
                    self.assertEqual(calls, [(argument, 3)])
                self.assertEqual(self.sink.events, [])

    def test_generator_steps_and_returns_its_value_when_span_setup_raises(self):
        from unittest.mock import patch

        argument, result = object(), object()
        calls = []

        @self.t.traced
        def work(value, *, count):
            calls.append((value, count))
            return (yield value)

        self.t.set_trace_sink(self.sink)
        for internal in ("_Open", "_capture_input"):
            with self.subTest(internal=internal), patch.object(self.t, internal, side_effect=RuntimeError):
                calls.clear()
                iterator = work(argument, count=3)
                self.assertEqual(calls, [])
                try:
                    self.assertIs(next(iterator), argument)
                    with self.assertRaises(StopIteration) as stopped:
                        iterator.send(result)
                    self.assertIs(stopped.exception.value, result)
                finally:
                    self.assertEqual(calls, [(argument, 3)])
                self.assertEqual(self.sink.events, [])

    def test_async_generator_steps_and_raises_its_error_when_span_setup_raises(self):
        from unittest.mock import patch

        argument, sent, error = object(), object(), ValueError("generator error")
        calls = []

        @self.t.traced
        async def work(value, *, count):
            calls.append((value, count))
            received = yield value
            self.assertIs(received, sent)
            raise error

        async def run():
            iterator = work(argument, count=3)
            self.assertEqual(calls, [])
            try:
                self.assertIs(await anext(iterator), argument)
                with self.assertRaises(ValueError) as raised:
                    await iterator.asend(sent)
                self.assertIs(raised.exception, error)
            finally:
                self.assertEqual(calls, [(argument, 3)])

        self.t.set_trace_sink(self.sink)
        for internal in ("_Open", "_capture_input"):
            with self.subTest(internal=internal), patch.object(self.t, internal, side_effect=MemoryError):
                calls.clear()
                asyncio.run(run())
                self.assertEqual(self.sink.events, [])

    def test_create_returns_its_result_when_call_credentials_fail(self):
        from unittest.mock import patch

        body, result = {"model": "m", "messages": []}, reply()
        calls = []

        def create(request, *, timeout):
            calls.append((request, timeout))
            return result

        self.t.set_trace_sink(self.sink)
        for internal in ("_client_secrets", "_remember_client_secrets"):
            with self.subTest(internal=internal):
                raw = sync_client(create, api_key=scratch_value())
                client = self.t.wrap_openai(raw)
                raw.api_key = scratch_value()
                calls.clear()
                with patch.object(self.t, internal, side_effect=RuntimeError) as failing:
                    for count in (1, 2):
                        try:
                            self.assertIs(client.chat.completions.create(body, timeout=3), result)
                        finally:
                            self.assertEqual(calls, [(body, 3)] * count)
                            self.assertIs(calls[-1][0], body)
                        self.assertEqual(self.sink.events, [])
                    self.assertEqual(failing.call_count, 2)

    def test_async_create_raises_its_error_when_call_credentials_fail(self):
        from unittest.mock import patch

        body, error = {"model": "m", "messages": []}, ValueError("provider error")
        calls = []

        async def create(request, *, timeout):
            calls.append((request, timeout))
            raise error

        self.t.set_trace_sink(self.sink)
        for internal in ("_client_secrets", "_remember_client_secrets"):
            with self.subTest(internal=internal):
                raw = sync_client(create, api_key=scratch_value())
                client = self.t.wrap_openai(raw)
                raw.api_key = scratch_value()
                calls.clear()
                with patch.object(self.t, internal, side_effect=MemoryError):
                    try:
                        with self.assertRaises(ValueError) as raised:
                            asyncio.run(client.chat.completions.create(body, timeout=3))
                        self.assertIs(raised.exception, error)
                    finally:
                        self.assertEqual(calls, [(body, 3)])
                        self.assertIs(calls[-1][0], body)
                    self.assertEqual(self.sink.events, [])

    def test_wrap_delegates_when_initial_credentials_fail_and_records_after_recovery(self):
        from unittest.mock import patch

        self.t.set_trace_sink(self.sink)
        for internal in ("_client_secrets", "_remember_client_secrets"):
            with self.subTest(internal=internal):
                key = scratch_value()
                result = reply(key)
                calls = []

                def create(**body):
                    calls.append(body)
                    return result

                raw = sync_client(create, api_key=key)
                body = {"model": "m", "messages": [{"role": "user", "content": key}]}
                client = None
                with patch.object(self.t, internal, side_effect=RuntimeError):
                    try:
                        client = self.t.wrap_openai(raw)
                        self.assertIs(client.chat.completions.create(**body), result)
                    finally:
                        self.assertIsNotNone(client)
                        self.assertEqual(calls, [body])
                    self.assertEqual(self.sink.events, [])
                self.assertIs(client.chat.completions.create(**body), result)
                self.assertEqual(calls, [body, body])
                self.assertEqual(len(self.sink.events), 1)
                self.assertNotIn(key, json.dumps(self.sink.events))
                self.sink.events.clear()
                for stop in (KeyboardInterrupt, SystemExit):
                    with patch.object(self.t, internal, side_effect=stop):
                        with self.assertRaises(stop):
                            self.t.wrap_openai(raw)
                        if internal == "_remember_client_secrets":
                            raw.api_key = scratch_value()
                        with self.assertRaises(stop):
                            client.chat.completions.create(**body)
                self.assertEqual(calls, [body, body])
                self.assertEqual(self.sink.events, [])

    def test_stream_iterates_when_the_deferred_thread_cannot_start(self):
        from unittest.mock import patch

        items, calls, read = [chunk("one"), chunk("two")], [], []
        body = {"model": "m", "messages": [], "stream": True}

        def create(**request):
            calls.append(request)
            return IterableOnly(items)

        self.t.set_trace_sink(self.sink)
        client = self.t.wrap_openai(sync_client(create, api_key=scratch_value()))
        with patch.object(self.t, "_deferred", self.t._DeferredState()), \
                patch.object(self.t.threading.Thread, "start", side_effect=MemoryError) as start:
            try:
                read.extend(client.chat.completions.create(**body))
            finally:
                self.assertEqual(calls, [body])
                self.assertEqual(read, items)
            start.assert_called_once()

    def test_stream_close_returns_the_provider_result_when_deferred_put_raises(self):
        from unittest.mock import Mock, patch

        first, result, closed = chunk("one"), object(), []

        class Stream(IterableOnly):
            def close(self):
                closed.append(self)
                return result

        raw = Stream([first, chunk("two")])
        self.t.set_trace_sink(self.sink)
        client = self.t.wrap_openai(sync_client(lambda **body: raw, api_key=scratch_value()))
        stream = client.chat.completions.create(model="m", messages=[], stream=True)
        for item in stream:
            self.assertIs(item, first)
            break
        put = Mock(side_effect=MemoryError)
        state = SimpleNamespace(used=False, queue=SimpleNamespace(put=put))
        with patch.object(self.t, "_deferred", state):
            try:
                self.assertIs(stream.close(), result)
            finally:
                self.assertEqual(closed, [raw])
        put.assert_called_once()
        self.assertEqual(self.sink.events, [])

    def test_stream_aclose_raises_the_provider_error_when_deferred_put_raises(self):
        from unittest.mock import Mock, patch

        first, error, closed = chunk("one"), ValueError("close error"), []

        class Stream:
            async def __aiter__(self):
                yield first
                yield chunk("two")

            async def aclose(self):
                closed.append(self)
                raise error

        raw = Stream()

        async def run():
            self.t.set_trace_sink(self.sink)
            client = self.t.wrap_openai(sync_client(lambda **body: raw, api_key=scratch_value()))
            stream = client.chat.completions.create(model="m", messages=[], stream=True)
            async for item in stream:
                self.assertIs(item, first)
                break
            put = Mock(side_effect=MemoryError)
            state = SimpleNamespace(used=False, queue=SimpleNamespace(put=put))
            with patch.object(self.t, "_deferred", state):
                try:
                    with self.assertRaises(ValueError) as raised:
                        await stream.aclose()
                    self.assertIs(raised.exception, error)
                finally:
                    self.assertEqual(closed, [raw])
            put.assert_called_once()
            self.assertEqual(self.sink.events, [])

        asyncio.run(run())


class Contract(TracingCase):
    """The recorded input is the call's input, reading a user object cannot change the call, and a sink cannot recurse."""

    def test_a_sink_that_calls_a_traced_function_does_not_trace_itself(self):
        inner = self.t.traced(lambda value: value, name="inner")
        recorded = []

        class Reentrant:
            def record(self, event):
                recorded.append(event["data"]["name"])
                inner(event["data"]["name"])

        self.t.set_trace_sink(Reentrant())
        self.assertEqual(self.t.traced(lambda: 5, name="outer")(), 5)
        self.assertEqual(recorded, ["outer"])
        self.assertEqual(inner("later"), "later")

    def test_the_input_is_snapshotted_before_the_call_runs(self):
        @self.t.traced
        def grow(items, tag):
            items.append("added")
            tag["seen"] = True
            return len(items)

        items, tag = ["first"], {"seen": False}
        self.t.set_trace_sink(self.sink)
        self.assertEqual(grow(items, tag), 2)
        self.assertEqual(self.data()["attributes"]["input"], {"items": ["first"], "tag": {"seen": False}})

    def test_a_base_exception_raised_by_reading_a_user_object_does_not_change_the_calls_outcome(self):
        class Stop(BaseException):
            pass

        class Hostile(collections.abc.Mapping):
            def __getitem__(self, key):
                raise Stop()

            def __iter__(self):
                raise Stop()

            def __len__(self):
                raise Stop()

            def items(self):
                raise Stop()

        @self.t.traced
        def work(item):
            return Hostile()

        @self.t.traced
        def boom(item):
            raise ValueError("own error")

        self.t.set_trace_sink(self.sink)
        result = work(Hostile())
        self.assertIsInstance(result, Hostile)
        with self.assertRaises(ValueError):
            boom(Hostile())
        self.assertEqual([e["data"]["status"] for e in self.sink.events], ["OK", "ERROR"])


class Credentials(TracingCase):
    """Every credential a wrapped client holds is masked in every span, in the spellings it can take."""

    def content_client(self, keys, **holders):
        """A client whose answer repeats ``keys`` in its text; ``holders`` set extra attributes on it."""
        client = sync_client(lambda **body: reply(" ".join(keys)))
        for name, value in holders.items():
            setattr(client, name, value)
        return client

    def recorded_with(self, client, keys):
        wrapped = self.t.wrap_openai(client)
        self.t.set_trace_sink(self.sink)
        wrapped.chat.completions.create(model="m", messages=[{"role": "user", "content": " ".join(keys)}])
        self.settle()
        return json.dumps(self.sink.events)

    def test_an_error_records_its_type_and_its_class_code_and_no_exception_text(self):
        key = scratch_value("sk-")

        class Refused(Exception):
            code = "rate_limited"
            status_code = 429

        @self.t.traced
        def fail():
            raise Refused(f"refused for {key} at https://user:pw@example.test/")

        self.t.set_trace_sink(self.sink)
        with self.assertRaises(Refused):
            fail()
        attributes = self.data()["attributes"]
        self.assertEqual({k: v for k, v in attributes.items() if k.startswith(("error.", "http."))},
                         {"error.type": "Refused", "error.code": "rate_limited", "http.response.status_code": 429})
        self.assertNotIn("refused for", json.dumps(self.sink.events))

    def test_regular_header_values_remain_readable_and_credentials_are_masked(self):
        regular = {name: scratch_value(f"field-{index}-", 40) for index, name in enumerate(("CONTENT-TYPE", "User-Agent", "Accept", "X-Request-ID", "Request-Id"))}
        credential, dedicated, custom = scratch_value("team-", 40), "small-code", scratch_value("custom-", 40)
        values = [*regular.values(), credential, dedicated, custom]
        client = self.content_client(values, api_key=credential,
                                     default_headers={**regular, "X-Custom-Gate": custom, "X-Api-Key": dedicated, "x-correlation-id": credential})
        shown = self.recorded_with(client, values)
        for name, value in regular.items():
            self.assertTrue(value in shown, f"header {name} was masked")
        for label, value in zip(("api key", "named credential", "key-shaped custom value"), (credential, dedicated, custom)):
            self.assertFalse(value in shown, f"{label} was recorded")

    def test_every_credential_holder_of_a_wrapped_client_is_masked(self):
        keys = [scratch_value("k%d-" % i, 40) for i in range(12)]
        client = self.content_client(
            keys, api_key=keys[0],
            default_headers={"Authorization": f"Bearer {keys[1]}", "x-custom-gate": keys[2], "Accept": "application/json"},
            _custom_headers={"X-Api-Key": keys[3]},
            headers={"proxy-authorization": f"Basic {keys[4]}"},
            _client=SimpleNamespace(headers={"x-secret-handle": keys[5]}, auth=SimpleNamespace(token=keys[6], user_name="ann")),
            auth=SimpleNamespace(password=keys[7]), azure_ad_token=keys[8], _azure_ad_token=keys[9],
            organization=keys[10], project="proj_alpha")
        client.api_key = keys[0]
        dumped = self.recorded_with(client, keys[:10])
        for key in keys[:10]:
            self.assertNotIn(key, dumped)

    def test_a_wrapped_client_is_copied_deep_copied_and_pickled_as_a_wrapped_client(self):
        client = PlainClient()
        wrapped = self.t.wrap_openai(client)
        self.t.set_trace_sink(self.sink)
        for made in (copy.copy(wrapped), copy.deepcopy(wrapped), pickle.loads(pickle.dumps(wrapped))):
            self.sink.events.clear()
            self.assertIsNot(made, wrapped)
            self.assertEqual(made.chat.completions.create(model="m", messages=[])["model"], "gpt-4o-mini")
            self.assertEqual(len(self.sink.events), 1)
            self.assertEqual(made.label, "plain")

    def test_a_basic_credential_whose_password_holds_colons_is_masked_whole(self):
        import base64
        password = "abcd:efgh1234"
        header = "Basic " + base64.b64encode(f"bobbyboy:{password}".encode()).decode()
        client = self.content_client([password], default_headers={"Authorization": header})
        dumped = self.recorded_with(client, [password])
        self.assertNotIn("abcd", dumped)
        self.assertNotIn("efgh1234", dumped)

    def test_an_async_streams_aclose_records_it_as_abandoned(self):
        async def source():
            yield chunk("a")
            yield chunk("b")

        async def run():
            async def create(**body):
                return source()

            client = self.t.wrap_openai(SimpleNamespace(api_key=KEY, chat=SimpleNamespace(completions=SimpleNamespace(create=create))))
            self.t.set_trace_sink(self.sink)
            stream = await client.chat.completions.create(model="m", messages=[], stream=True)
            iterator = stream.__aiter__()
            await iterator.__anext__()
            await stream.aclose()
            self.settle()
            return list(self.sink.events)

        events = asyncio.run(run())
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["data"]["attributes"]["omega.stream.abandoned"], True)

    def test_an_organization_is_masked_only_when_it_is_key_shaped(self):
        key = scratch_value("org-", 40)
        dumped = self.recorded_with(self.content_client(["org-acme", key], organization=key, project="org-acme"), ["org-acme", key])
        self.assertNotIn(key, dumped)
        self.assertIn("org-acme", dumped)

    def test_rotations_are_deduplicated_for_one_client_owner(self):
        class Client:
            pass

        owner = Client()
        keys = [scratch_value("team-", 40) for _ in range(3)]
        self.t._remember_client_secrets((owner,), keys[:2])
        _, kept = self.t._client_secrets_kept[id(owner)]
        self.t._remember_client_secrets((owner,), keys[1:])
        _, updated = self.t._client_secrets_kept[id(owner)]
        self.assertIs(kept, updated)
        self.assertTrue(isinstance(updated, set), "rotations must support membership without a list scan")
        self.assertTrue(updated == set(keys), "rotation history missed a key or contained a duplicate")
        owner_id = id(owner)
        del owner
        self.assertNotIn(owner_id, self.t._client_secrets_kept)

    def test_a_key_reassigned_on_the_client_after_wrapping_is_masked(self):
        first, second = scratch_value("team-", 40), scratch_value("team-", 40)
        client = self.content_client([second], api_key=first)
        wrapped = self.t.wrap_openai(client)
        client.api_key = second
        self.t.set_trace_sink(self.sink)
        wrapped.chat.completions.create(model="m", messages=[{"role": "user", "content": f"key {second}"}])
        self.assertNotIn(second, json.dumps(self.sink.events))

    def test_complete_key_spellings_are_masked_and_cache_admission_is_bounded(self):
        import base64

        key = scratch_value("team-", 37) + "+/"
        raw = key.encode()
        spellings = [base64.b64encode(raw).decode(), base64.urlsafe_b64encode(raw).decode(),
                     base64.urlsafe_b64encode(raw).decode().rstrip("="), raw.hex(), raw.hex().upper()]
        client = self.content_client(spellings, api_key=key)
        wrapped = self.t.wrap_openai(client)
        self.t.set_trace_sink(self.sink)
        for index, spelling in enumerate(spellings):
            self.t.traced(lambda value: None)(spelling)
            self.assertTrue(self.data()["attributes"]["input"]["value"] == "[redacted]", f"spelling {index} was partly recorded")
        before = self.t._cached_spellings.cache_info()
        large = "z" * (self.t._MAX_SCAN + 1)
        self.assertTrue(self.t._spellings(large) == (large,), "an oversized key had encoded variants")
        self.assertEqual(self.t._cached_spellings.cache_info(), before)
        self.assertLessEqual(before.currsize, before.maxsize)
        self.assertIs(wrapped.api_key, key)

    def test_base64_and_hex_spellings_of_a_known_key_are_masked(self):
        import base64
        key = scratch_value("team-", 37)
        raw = key.encode()
        spellings = [base64.b64encode(raw).decode(), base64.urlsafe_b64encode(raw).decode().rstrip("="), raw.hex(), raw.hex().upper(),
                     base64.b64encode(b"a:" + raw).decode(), base64.b64encode(b"ab:" + raw).decode(), base64.b64encode(b"x" + raw).decode()]
        client = self.content_client(spellings, api_key=key)
        dumped = self.recorded_with(client, spellings)
        for spelling in spellings:
            self.assertNotIn(spelling[8:-8], dumped)

    def test_names_compare_without_case_hyphen_underscore_and_space(self):
        value = {"set_cookie": "a1", "Proxy_Authorization": "b2", "set cookie": "c3", "PROXY AUTHORIZATION": "d4", "Cookie": "e5",
                 "proxyauthorization": "f6", "author": "Ann"}
        self.t.set_trace_sink(self.sink)
        self.t.traced(lambda v: 1, name="n")(value)
        self.assertEqual(self.data()["attributes"]["input"]["v"],
                         {"set_cookie": "[redacted]", "Proxy_Authorization": "[redacted]", "set cookie": "[redacted]",
                          "PROXY AUTHORIZATION": "[redacted]", "Cookie": "[redacted]", "proxyauthorization": "[redacted]", "author": "Ann"})

    def test_numeric_token_counts_do_not_hide_other_fields_on_the_line(self):
        self.t.set_trace_sink(self.sink)
        observe = self.t.traced(lambda value: value)
        observe("max_tokens: 4096, state: ready\nX-OTP: hidden")
        self.assertEqual(self.data()["attributes"]["output"], "max_tokens: 4096, state: ready\nX-OTP: [redacted]")
        observe("max_tokens: not-a-count")
        self.assertEqual(self.data()["attributes"]["output"], "max_tokens: [redacted]")

    def test_auth_header_lines_mask_values_and_preserve_other_lines(self):
        labels = ("X-Api-Key", "Proxy-Authorization", "Session", "X-Hub-Signature", "ToTp", "Auth", "X-Secret")
        values = ("short", 'Digest username="sample", nonce="nonce", response="sample"', "sample", "small", "2468", "small", "two words")
        lines = [f"{name}: {value}" for name, value in zip(labels, values)]
        text = "\r\n".join(["request rejected", *lines, "Author: Ann", "Request-Id: sample-17"])
        wanted = "\r\n".join(["request rejected", *(f"{name}: " + ("Digest " if name == "Proxy-Authorization" else "") + "[redacted]" for name in labels), "Author: Ann", "Request-Id: sample-17"])
        self.t.set_trace_sink(self.sink)
        self.t.traced(lambda text: None)(text)
        self.assertTrue(self.data()["attributes"]["input"]["text"] == wanted, "header lines did not match the masked form")

        class Rejected(Exception):
            code = "X-Api-Key: short"

        @self.t.traced
        def fail():
            raise Rejected(text)

        with self.assertRaises(Rejected):
            fail()
        attributes = self.data()["attributes"]
        self.assertTrue(attributes["error.code"] == "X-Api-Key: [redacted]", "header line in error code was not masked")
        self.assertNotIn("request rejected", json.dumps(attributes))

    def test_auth_signature_and_otp_names_are_masked_in_json_text_too(self):
        text = '{"auth": "zzAuthValue1", "signature": "zzSigValue2", "x-hub-signature": "zzHub3", "otp": "482913", "author": "Ann"}'
        self.t.set_trace_sink(self.sink)
        self.t.traced(lambda v: 1, name="n")(text)
        shown = json.dumps(self.sink.events)
        for leaked in ("zzAuthValue1", "zzSigValue2", "zzHub3", "482913"):
            self.assertNotIn(leaked, shown)
        self.assertIn("Ann", shown)

    def test_a_key_another_client_takes_during_a_call_is_masked_in_that_call_input(self):
        import base64
        key = scratch_value()
        spellings = (key, base64.b64encode(key.encode()).decode(), key.encode().hex())

        def outer_create(**body):
            inner = self.t.wrap_openai(sync_client(lambda **_: reply("inner answer"), api_key=key))
            inner.chat.completions.create(model="m", messages=[{"role": "user", "content": "hello"}])
            return reply("outer answer")

        outer = self.t.wrap_openai(sync_client(outer_create, api_key=scratch_value()))
        self.t.set_trace_sink(self.sink)
        outer.chat.completions.create(model="m", messages=[{"role": "user", "content": "use " + " and ".join(spellings)}])
        self.assertEqual(len(self.sink.events), 2)
        shown = json.dumps(self.sink.events)
        for spelling in spellings:
            self.assertNotIn(spelling, shown)
            self.assertNotIn(spelling[:12], shown)
        self.assertIn("use [redacted] and [redacted] and [redacted]", shown)

    def test_an_authorization_value_on_a_folded_line_is_masked_for_each_scheme(self):
        self.t.set_trace_sink(self.sink)
        record = self.t.traced(lambda text: None, name="request")
        for scheme in ("Bot", "Basic", "Digest", "", "Bearer", "Token"):
            for fold in ("\n  ", "\r\n\t", " \n "):
                value = scratch_value()
                text = "GET /v1 HTTP/1.1\nAuthorization:" + fold + (scheme + " " if scheme else "") + value + "\nAccept: text/plain"
                record(text)
                shown = self.data()["attributes"]["input"]["text"]
                self.assertNotIn(value[:12], shown, (scheme, fold))
                self.assertTrue(shown.endswith("[redacted]\nAccept: text/plain"), (scheme, fold, shown))

    def test_a_folded_authorization_line_stops_at_the_next_header(self):
        self.t.set_trace_sink(self.sink)
        self.t.traced(lambda text: None, name="request")("Authorization:\nAccept: text/plain\nauthorization:\n  required here")
        self.assertEqual(self.data()["attributes"]["input"]["text"], "Authorization:\nAccept: text/plain\nauthorization:\n  required here")

    def test_a_key_a_traced_function_hands_to_a_client_it_makes_is_masked_in_its_input(self):
        key = scratch_value()

        @self.t.traced
        def answer(question, openai_key):
            client = self.t.wrap_openai(sync_client(lambda **_: reply("ok"), api_key=openai_key))
            client.chat.completions.create(model="m", messages=[{"role": "user", "content": question}])
            return "done"

        self.t.set_trace_sink(self.sink)
        self.assertEqual(answer("Where is order A-1042?", key), "done")
        self.assertEqual(self.data()["attributes"]["input"], {"question": "Where is order A-1042?", "openai_key": "[redacted]"})
        self.assertNotIn(key[:12], json.dumps(self.sink.events))

    def test_a_key_of_a_client_collected_inside_the_call_is_masked_in_that_span_and_the_next(self):
        key = scratch_value()

        class Client:
            def __init__(self, api_key):
                self.api_key = api_key
                self.chat = SimpleNamespace(completions=SimpleNamespace(create=lambda **_: reply("ok")))

        @self.t.traced
        def answer(settings):
            client = self.t.wrap_openai(Client(settings["azure"]))
            client.chat.completions.create(model="m", messages=[{"role": "user", "content": "hi"}])
            probe = weakref.ref(client)
            del client
            gc.collect()
            self.assertIsNone(probe())
            return "done"

        self.t.set_trace_sink(self.sink)
        answer({"azure": key})
        answer({"azure": key})
        functions = [event["data"] for event in self.sink.events if event["data"]["name"] == "answer"]
        self.assertEqual([span["attributes"]["input"] for span in functions], [{"settings": {"azure": "[redacted]"}}] * 2)
        self.assertNotIn(key[:12], json.dumps(self.sink.events))

    def test_a_heading_with_a_credential_name_keeps_a_prose_sentence_readable(self):
        self.t.set_trace_sink(self.sink)
        record = self.t.traced(lambda text: None, name="note")
        for text in ("Token: expires after one hour of use.", "Password: required for the admin page",
                     "Secret: the rotation runs every night"):
            record(text)
            self.assertEqual(self.data()["attributes"]["input"]["text"], text)
        value = scratch_value()
        for text in ("Password: " + value, "Secret: correct horse battery staple", "Token: " + value + " for the admin page"):
            record(text)
            self.assertTrue(self.data()["attributes"]["input"]["text"].endswith("[redacted]"), text)

    def test_an_organization_and_project_with_word_parts_and_a_generated_part_are_masked(self):
        import base64
        organization = "sk-proj-" + scratch_value(length=56)
        project = ".".join("Ab" + scratch_value(length=20) for _ in range(3))
        client = sync_client(lambda **_: reply("ok"), api_key=scratch_value())
        client.organization, client.project = organization, project
        self.t.wrap_openai(client)
        self.t.set_trace_sink(self.sink)
        for value in (organization, project):
            spelled = base64.b64encode(value.encode()).decode()
            self.t.traced(lambda text: None, name="note")("id " + spelled + " and " + value.encode().hex())
            self.assertEqual(self.data()["attributes"]["input"]["text"], "id [redacted] and [redacted]")

    def test_word_like_and_dotted_values_stay_readable_as_organization_and_project(self):
        client = sync_client(lambda **_: reply("ok"), api_key=scratch_value())
        client.organization, client.project = "team-alpha-research", "billing.service.v2"
        self.t.wrap_openai(client)
        self.t.set_trace_sink(self.sink)
        self.t.traced(lambda text: None, name="note")("team-alpha-research uses billing.service.v2")
        self.assertEqual(self.data()["attributes"]["input"]["text"], "team-alpha-research uses billing.service.v2")

    def test_a_key_learned_during_a_call_is_masked_in_its_input_when_encoded_or_repeated(self):
        import urllib.parse
        key = scratch_value(length=24)
        name_key = "request.model"
        texts = ["see " + urllib.parse.quote(key[:12] + "/" + key[12:], safe=""), (key + " ") * 60]

        def outer_create(**body):
            for value in (key[:12] + "/" + key[12:], key, name_key):
                self.t.wrap_openai(sync_client(lambda **_: reply("inner"), api_key=value))
            return reply("outer")

        outer = self.t.wrap_openai(sync_client(outer_create, api_key=scratch_value()))
        self.t.set_trace_sink(self.sink)
        for text in texts:
            outer.chat.completions.create(model="gpt-4o-mini", messages=[{"role": "user", "content": text}])
            attributes = self.data()["attributes"]
            self.assertEqual(attributes.get("gen_ai.request.model"), "gpt-4o-mini")
            content = attributes["input"][0]["content"]
            self.assertNotIn(key[:12], content)
            self.assertLessEqual(len(content), 1025)

    def test_the_close_pass_masks_against_the_keys_learned_during_the_span(self):
        class Client:
            def __init__(self, api_key):
                self.api_key = api_key
                self.chat = SimpleNamespace(completions=SimpleNamespace(create=lambda **_: reply("ok")))

        @self.t.traced
        def summarize(*parts):
            self.t.wrap_openai(Client(scratch_value()))
            return len(parts)

        from unittest.mock import patch
        parts = ["word " * 240 + str(index) for index in range(8)]
        self.t.set_trace_sink(self.sink)
        work, held = {}, []
        real = self.t._scrub_cut
        for clients in (8, 64, 256, 512):
            held.extend(self.t.wrap_openai(Client(scratch_value())) for _ in range(clients - len(held)))
            counted = []

            def scrub_cut(text, known, *rest, **named):
                counted.append(len(known))
                return real(text, known, *rest, **named)

            with patch.object(self.t, "_scrub_cut", scrub_cut):
                self.assertEqual(summarize(*parts), 8)
            work[clients] = sum(counted)
            self.assertTrue(self.data()["attributes"]["input"]["parts"][0].endswith("…"))
        # Each recorded text and name is read once against the one key the call learned, whatever the number of clients.
        self.assertEqual(work, {8: 9, 64: 9, 256: 9, 512: 9})

    def test_keys_of_many_clients_made_and_collected_inside_one_call_are_masked_in_its_input(self):
        class Client:
            def __init__(self, api_key):
                self.api_key = api_key
                self.chat = SimpleNamespace(completions=SimpleNamespace(create=lambda **_: reply("ok")))

        @self.t.traced
        def rotate_all(tenant_keys):
            for key in tenant_keys:
                client = self.t.wrap_openai(Client(key))
                client.chat.completions.create(model="m", messages=[{"role": "user", "content": "hi"}])
                del client
                gc.collect()
            return len(tenant_keys)

        keys = [scratch_value() for _ in range(80)]
        self.t.set_trace_sink(self.sink)
        self.assertEqual(rotate_all(keys), 80)
        shown = json.dumps(self.sink.events)
        self.assertEqual([index for index, key in enumerate(keys) if key[:12] in shown], [])
        self.assertEqual(self.data()["attributes"]["input"]["tenant_keys"][:3], ["[redacted]"] * 3)

    def test_a_key_a_client_sets_during_its_own_create_is_masked_in_that_call(self):
        key = scratch_value()

        class Client:
            def __init__(self):
                self.api_key = scratch_value()
                self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

            def create(self, **body):
                self.api_key = key
                return reply("signed with " + key)

        client = self.t.wrap_openai(Client())
        self.t.set_trace_sink(self.sink)
        client.chat.completions.create(model="m", messages=[{"role": "user", "content": "use " + key}])
        attributes = self.data()["attributes"]
        self.assertEqual(attributes["input"][0]["content"], "use [redacted]")
        self.assertEqual(attributes["output"], "signed with [redacted]")
        self.assertNotIn(key[:12], json.dumps(self.sink.events))

    def test_a_text_that_ends_with_an_ellipsis_keeps_its_end_when_a_key_is_learned_during_the_call(self):
        key = scratch_value()

        @self.t.traced
        def note(text):
            self.t.wrap_openai(sync_client(lambda **_: reply("ok"), api_key=key))
            return "done"

        text = "see the draft " + key[:10] + "…"
        self.t.set_trace_sink(self.sink)
        note(text)
        self.assertEqual(self.data()["attributes"]["input"], {"text": text})

    def test_a_span_open_while_more_keys_arrive_than_the_log_holds_records_its_input_withheld(self):
        class Client:
            def __init__(self, api_key):
                self.api_key = api_key
                self.chat = SimpleNamespace(completions=SimpleNamespace(create=lambda **_: reply("ok")))

        @self.t.traced
        def onboard(tenant_keys):
            clients = [self.t.wrap_openai(Client(key)) for key in tenant_keys]
            del clients
            gc.collect()
            return len(tenant_keys)

        keys = [scratch_value() for _ in range(1100)]
        self.t.set_trace_sink(self.sink)
        self.assertEqual(onboard(keys), len(keys))
        shown = json.dumps(self.sink.events)
        self.assertEqual([index for index, key in enumerate(keys[:40]) if key[:12] in shown], [])
        self.assertEqual(self.data()["attributes"]["input"], "[withheld: over 1024 keys learned while the span was open]")
        self.assertEqual(self.data()["status"], "OK")


async def _await(value):
    return await value


def new_suite():
    names = [TracedSync, TracedAsync, WeirdValues, Masking, WrapOpenAI, Streaming, Sinks, Robustness, Credentials, Contract, CrossLanguage]
    return unittest.TestSuite(case(name) for case in names for name in sorted(case.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True, help="Absolute JSON report path")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=helpers.JsonResult).run(new_suite())
    report = {"evidence": "deterministic-fixture", "native_acceptance": False, "tests_run": result.testsRun,
              "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")},
              "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
