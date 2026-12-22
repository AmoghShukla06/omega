"""Native compiled LangGraph exports with scoped SDK checkpoints and the project store."""
import asyncio
import hashlib
from itertools import permutations, product
import json
from math import factorial
import os
import re
import secrets
import sys
import tempfile
import unicodedata
import uuid
from contextlib import AsyncExitStack, aclosing, asynccontextmanager
from contextvars import ContextVar
from pathlib import Path
from time import monotonic
from types import ModuleType, SimpleNamespace
from weakref import WeakKeyDictionary
import asyncio

from omega_bridge import persistence
from omega_bridge.store_filter import native_filter
from omega_bridge.registry import Found, json_value, state_parts, valid_checkpoint_namespace, valid_replay_namespace, valid_configurable, valid_recursion_limit

ADAPTER_ID = "langgraph"
IMPORT_ROOTS = ("langgraph",)
OPTIONAL_ENV = ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL",
                "LANGSMITH_TRACING", "LANGSMITH_API_KEY", "LANGSMITH_ENDPOINT", "LANGSMITH_PROJECT")


def _is_functional(graph):
    """Recognize the SDK's entrypoint wiring, not arbitrary Pregel instances.

    The pinned SDK returns a plain Pregel, not an entrypoint subclass. Its native
    return/save mappers distinguish that layout from user-built Pregel programs.
    This is SDK shape recognition, not an import/execution sandbox.
    """
    from langgraph.pregel import Pregel

    # Decide on the exact type first: discovery must not import (open) anything
    # for ordinary module values, compiled graphs included.
    if type(graph) is not Pregel:
        return False

    if (graph.input_channels != "__start__"
            or graph.output_channels != "__end__" or graph.stream_channels != "__end__"
            or not {"__start__", "__end__", "__previous__"}.issubset(graph.channels)
            or len(graph.nodes) != 1):
        return False
    node = next(iter(graph.nodes.values()))
    # Pinned SDK (1.2.22, observed on E2B): triggers ["__start__"], channels "__start__".
    if node.triggers != ["__start__"] or node.channels not in ("__start__", ["__start__"]):
        return False
    # The return/save mappers are closures that entrypoint.__call__ defines in
    # langgraph.func; user-built Pregel writers cannot carry these qualified names
    # from that module by accident.
    native = {"__end__": "entrypoint.__call__.<locals>._pluck_return_value",
              "__previous__": "entrypoint.__call__.<locals>._pluck_save_value"}
    mapped = {write.channel for writer in node.writers for write in getattr(writer, "writes", ())
              if getattr(write, "channel", None) in native
              and getattr(getattr(write, "mapper", None), "__module__", None) == "langgraph.func"
              and getattr(write.mapper, "__qualname__", None) == native[write.channel]}
    return mapped == set(native)


def _bridge_owns_state(agent):
    """True when the bridge's SQLite saver is the thread's state: no saver, the inherit marker, or a saver of the user's.

    Every execution runs on a copy carrying the adapter-owned saver, so a saver the graph was compiled with is
    never read or written (LangGraph Platform replaces it the same way). `checkpointer=False` promises no
    persistence: such a graph still runs, but the state operations stay unadvertised.
    """
    from langgraph.checkpoint.base import BaseCheckpointSaver

    saver = agent.checkpointer
    return saver is None or saver is True or isinstance(saver, BaseCheckpointSaver)


def _checkpointer_loadable(agent):
    from langgraph.checkpoint.base import BaseCheckpointSaver

    saver = agent.checkpointer
    return saver is None or isinstance(saver, (bool, BaseCheckpointSaver))


def own_checkpointer_notice(entry_id, agent):
    """One calm line per entry that brings a checkpointer; the user's saver is replaced, never used."""
    saver = agent.checkpointer
    if saver is None:
        return
    name = "False" if saver is False else "True" if saver is True else type(saver).__name__
    if saver is False:
        print("graph " + entry_id + ": checkpointer=False; runs use the bridge store, state operations are not offered",
              file=sys.stderr)
    else:
        print("graph " + entry_id + ": own checkpointer (" + name + ") replaced; threads live in the bridge store",
              file=sys.stderr)


def select(module: ModuleType, name: str, *, factory: bool = False) -> Found:
    from langgraph.graph.state import CompiledStateGraph
    from pydantic.errors import PydanticInvalidForJsonSchema, PydanticSchemaGenerationError

    if not isinstance(module, ModuleType) or not name.isidentifier() or name.startswith("_"):
        raise ValueError("Expected a public compiled graph export")
    graph = vars(module)[name]
    # Only a langgraph.json selector (factory=True) may name a graph factory; discovery never calls exports.
    selected_factory = (graph, _factory_parameter(graph)) if factory and _is_graph_factory(graph) else None
    if selected_factory is not None:
        graph = _discovery_graph(*selected_factory)
    functional = _is_functional(graph)
    if not isinstance(graph, CompiledStateGraph) and not functional:
        raise ValueError("Expected a CompiledStateGraph or native @entrypoint export")
    if not _checkpointer_loadable(graph):
        raise ValueError("Unsupported graph checkpointer")
    label = graph.name
    try:
        context_schema = graph.get_context_jsonschema()
    except (PydanticSchemaGenerationError, PydanticInvalidForJsonSchema, TypeError, ValueError) as error:
        # Unrenderable context types are not advertised; settings-free runs must stay loadable.
        schema = graph.context_schema
        print("context schema not advertised: " + getattr(schema, "__name__", type(schema).__name__)
              + " (" + type(error).__name__ + ")", file=sys.stderr)
        context_schema = None
    input_schema = {"type": "object"}
    if functional:
        try:
            input_schema = graph.get_input_jsonschema()
        except (PydanticSchemaGenerationError, PydanticInvalidForJsonSchema, TypeError, ValueError):
            input_schema = {}  # Never guess state keys for an opaque functional input.
    schemas = _schemas(graph, functional)
    if not functional and "input" in schemas:
        input_schema = schemas["input"]  # The compiled graph's own input schema, within the size bound.
    # A functional @entrypoint has no StateGraph builder: no static root topology to show.
    topology = None if functional else _with_groups(graph, _topology(graph))
    if selected_factory is not None:
        _FACTORIES[graph] = selected_factory
    return Found(graph, {
        "id": module.__name__ + "." + name,
        "label": label if isinstance(label, str) and label.strip() else name,
        "framework": "langgraph", "state": "native", "streams": ["message", "update", "custom"],
        "interrupts": True, "requiredEnv": [], "optionalEnv": list(OPTIONAL_ENV),
        "inputSchema": input_schema,
        **({"contextSchema": context_schema} if context_schema is not None else {}),
        **({"graph": topology} if topology is not None else {}),
        **({"schemas": schemas} if schemas else {}),
    })


SCHEMA_BYTES_MAX = 1048576  # Per schema, as compact UTF-8 JSON (1 MiB); Studio refuses a larger one (BRIDGE_SCHEMA_BYTES_MAX).
# Internal configurable keys langgraph_api leaves out of config_schema (langgraph-api 0.18.3, api/assistants.py:66-72).
EXCLUDED_CONFIG_KEYS = ("__pregel_checkpointer", "__pregel_store", "checkpoint_id", "checkpoint_ns", "thread_id")


def _schemas(graph, functional):
    """LangGraph's own JSON schemas, as langgraph_api's assistants get_schemas builds them.

    input/output: get_input_jsonschema / get_output_jsonschema. state: one optional field per
    state channel, typed by the channel's update type (Any when that type has no JSON schema).
    config: the inner `configurable` model without LangGraph's internal keys, titled after the
    graph's config type, or {} when there is none (langgraph_api's config_schema, not the
    get_config_jsonschema wrapper). A functional @entrypoint has its state schema too, as
    langgraph_api serves it. A schema that
    cannot be rendered, is not plain JSON or is larger than SCHEMA_BYTES_MAX is not advertised
    and is named on stderr; the others are kept. No node, routing function or I/O runs.
    """
    import warnings

    def state():
        from typing import Any
        from langchain_core.runnables.utils import create_model  # As langgraph_api builds it: keeps a channel such as __end__.

        fields = {}
        for key in graph.stream_channels_list:
            kind = graph.channels[key].UpdateType
            try:
                create_model(key, __root__=(kind, None)).model_json_schema()
                fields[key] = (kind, None)
            except Exception:
                fields[key] = (Any, None)
        return create_model(graph.get_name("State"), **fields).model_json_schema()

    def config():
        from pydantic import TypeAdapter

        fields = getattr(graph.config_schema(), "model_fields", None) or {}  # Deprecated; langgraph_api still reads it.
        if "configurable" not in fields:
            return {}
        schema = TypeAdapter(fields["configurable"].annotation).json_schema()
        for key in EXCLUDED_CONFIG_KEYS:
            schema.get("properties", {}).pop(key, None)
        if getattr(getattr(graph, "config_type", None), "__name__", None) is not None:
            schema["title"] = graph.config_type.__name__
        return schema

    def declared(name):
        builder = None if functional else getattr(graph, "builder", None)
        kind = getattr(graph, "context_schema", None) if name == "config" else getattr(builder, name + "_schema", None)
        shown = getattr(kind, "__name__", None)
        return shown if isinstance(shown, str) and shown.isidentifier() else name

    makers = {"input": graph.get_input_jsonschema, "output": graph.get_output_jsonschema,
              "state": state, "config": config}
    schemas = {}
    for name, make in makers.items():
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")  # Discovery output stays the named lines below, never SDK warnings.
                schema = make()
            if not isinstance(schema, dict):
                raise TypeError("not a JSON object")
            text = json.dumps(schema, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
            if len(text.encode("utf-8")) > SCHEMA_BYTES_MAX:
                raise ValueError("larger than " + str(SCHEMA_BYTES_MAX) + " bytes")
        except Exception as error:
            print(name + " schema not advertised: " + declared(name) + " (" + type(error).__name__ + ")", file=sys.stderr)
            continue
        schemas[name] = json.loads(text)
    return schemas


# langgraph.json graph factories (LangGraph Platform langgraph-api 0.18.3 _factory_utils / get_graph):
# the selected graph of a factory entry -> (factory, its config parameter name or None).
_FACTORIES = WeakKeyDictionary()


def _is_graph_factory(value):
    from langgraph.graph import StateGraph
    from langgraph.pregel import Pregel

    return callable(value) and not isinstance(value, (StateGraph, Pregel))


def _factory_parameter(factory):
    """No argument, one config argument, one ServerRuntime argument, or both in either order; passed by name.

    As langgraph-api 0.18.3 `_factory_utils` classifies them: a parameter is the runtime when its annotation names
    ServerRuntime; with two parameters exactly one must be the runtime and the other receives the config.
    Everything else is refused by name, before any call.
    """
    import inspect

    try:
        parameters = list(inspect.signature(factory).parameters.values())
    except (TypeError, ValueError):
        raise ValueError("Graph factory signature is not readable") from None
    if not parameters:
        return None
    if len(parameters) > 2 or any(parameter.kind not in (parameter.POSITIONAL_OR_KEYWORD, parameter.KEYWORD_ONLY)
                                  for parameter in parameters):
        raise ValueError("Graph factories take no argument, a config argument, a ServerRuntime argument, or both")

    def is_runtime(parameter):
        annotation = parameter.annotation if isinstance(parameter.annotation, str) else repr(parameter.annotation)
        return "ServerRuntime" in annotation

    runtime = [parameter for parameter in parameters if is_runtime(parameter)]
    if len(parameters) == 1:
        return _RuntimeParameter(parameters[0].name) if runtime else parameters[0].name
    if len(runtime) != 1:
        raise ValueError("Graph factories with two arguments take one ServerRuntime and one config argument")
    other = next(parameter for parameter in parameters if parameter is not runtime[0])
    return _RuntimeParameter(runtime[0].name, config=other.name)


class _RuntimeParameter(str):
    """The name of a factory's ServerRuntime argument (passed by keyword); `config` names its config argument, if any."""

    def __new__(cls, name, config=None):
        value = super().__new__(cls, name)
        value.config = config
        return value


def _discovery_store():
    from langgraph.store.base import PutOp
    from langgraph.store.memory import InMemoryStore

    class ReadOnlyStore(InMemoryStore):
        def batch(self, ops):
            if any(isinstance(op, PutOp) for op in ops):
                raise PermissionError("The Store is read-only while a graph is described")
            return super().batch(ops)

        async def abatch(self, ops):
            if any(isinstance(op, PutOp) for op in ops):
                raise PermissionError("The Store is read-only while a graph is described")
            return await super().abatch(ops)

    return ReadOnlyStore()


def _factory_result(graph):
    from langgraph.graph.state import CompiledStateGraph

    if not isinstance(graph, CompiledStateGraph) and not _is_functional(graph):
        raise ValueError("Graph factories must return a CompiledStateGraph or native @entrypoint graph")
    if not _checkpointer_loadable(graph):
        raise ValueError("Unsupported graph checkpointer")
    return graph


def _server_runtime(access_context, store, context=None):
    """The runtime LangGraph Platform builds (langgraph-api _factory_utils.build_server_runtime): the execution
    variant carries the run's context; every other access context is the read variant. No custom auth user."""
    import copy
    from langgraph_sdk.runtime import _ExecutionRuntime, _ReadRuntime

    if access_context == "threads.create_run":
        return _ExecutionRuntime(access_context=access_context, user=None, store=store,
                                 context=None if context is None else copy.copy(context))
    return _ReadRuntime(access_context=access_context, user=None, store=store)


@asynccontextmanager
async def _factory_graph(factory, parameter, config, runtime=None):
    """Call a factory with its own copy of the config; a returned context manager stays open while in use."""
    import copy

    if isinstance(parameter, _RuntimeParameter):
        arguments = {parameter: runtime}
        if parameter.config is not None:
            arguments[parameter.config] = copy.deepcopy(config)
        value = factory(**arguments)
    else:
        value = factory(**({} if parameter is None else {parameter: copy.deepcopy(config)}))
    if hasattr(value, "__aenter__") and hasattr(value, "__aexit__"):
        async with value as graph:
            yield _factory_result(graph)
    elif hasattr(value, "__enter__") and hasattr(value, "__exit__"):
        with value as graph:
            yield _factory_result(graph)
    else:
        yield _factory_result(await value if asyncio.iscoroutine(value) else value)


def _discovery_graph(factory, parameter):
    """Describe the graph the factory builds for an empty config, as Platform's default assistant does."""
    async def build():
        runtime = None
        if isinstance(parameter, _RuntimeParameter):
            # Native hands discovery the deployment store. The bridge's data directory is chosen per run, so
            # describing gets an empty store that reads like an unused one and refuses writes.
            runtime = _server_runtime("assistants.read", _discovery_store())
        async with _factory_graph(factory, parameter, {"configurable": {}}, runtime) as graph:
            # An entry of its own: a factory may return a module graph that another entry also selects.
            return graph.copy()
    return asyncio.run(build())


async def _run_access_context(thread_state):
    """The access context langgraph-api uses for this call: an idle state edit is `threads.update`, a run is not.

    run() reads a selector-free update as a Command(update) resume (it executes nodes) when the thread has a
    pending interrupt, so that case is a run too. The factory is built before run() reads the snapshot, hence the
    checkpoint is read here (no graph needed).
    """
    resume = thread_state.get("resume")
    fields = resume.get("__omega_command__") if isinstance(resume, dict) else None
    if (isinstance(fields, dict) and isinstance(fields.get("update"), dict) and "continue" not in fields
            and not set(fields) - {"update", "as_node", "checkpoint_id", "checkpoint_ns"}):
        if (not {"as_node", "checkpoint_id", "checkpoint_ns"}.intersection(fields)
                and await _has_pending_interrupt(thread_state)):
            return "threads.create_run"
        return "threads.update"
    return "threads.create_run"



def _checkpoints_exist(database):
    """Whether the thread's checkpoints can exist: always on Postgres (the schema holds them), else the SQLite file."""
    return persistence.active_target() is not None or database.is_file()


def _thread_of(thread_state):
    return thread_state["threadId"] if thread_state["threadId"] is not None else thread_state["runId"]


def _scoped_thread(saver, thread):
    """The id the saver's tables hold for `thread` (direct SQL on Postgres); SQLite's per-thread file holds it verbatim."""
    from omega_bridge import saver_scope

    entry = getattr(saver, "scope_entry", None)
    return thread if entry is None else saver_scope.scoped_thread_id(entry, thread)


@asynccontextmanager
async def _checkpointer(database, thread_state):
    """The saver: Postgres when a database URI is configured (persistence.py), else this thread's SQLite file.

    Under Postgres the deployment's tables hold every entry's rows, so the saver is restricted to the entry of
    `thread_state` (saver_scope.py): the graph and the callers still see the original thread id."""
    target = persistence.active_target()
    if target is None:
        async with _auth_stripping_saver().from_conn_string(str(database)) as saver:
            yield saver
        return
    from omega_bridge import saver_scope

    entry = thread_state.get("entryId")
    if not isinstance(entry, str) or not entry:
        raise saver_scope.ScopeRefused()  # no entry, no scope: never the whole deployment's table
    from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver

    # The auth keys are removed inside the entry scope, before the Postgres saver sees the config.
    async with persistence.open_saver(target, persistence.active_deployment(),
                                      saver_class=_auth_stripping_saver(AsyncPostgresSaver)) as saver:
        yield saver_scope.EntryScopedSaver(saver, entry, _thread_of(thread_state))


async def _saver_rows(saver, sqlite_query, postgres_query, params):
    """Rows of a read-only query on the saver's own tables, as tuples, for whichever backend the saver is."""
    if persistence.active_target() is None:
        async with saver.conn.execute(sqlite_query, params) as cursor:
            async for row in cursor:
                yield tuple(row)
        return
    cursor = await saver.conn.execute(postgres_query, params)
    async for row in cursor:
        yield tuple(row.values())


async def _has_pending_interrupt(thread_state):
    """Whether the thread's head checkpoint holds an interrupt write whose task has not completed."""
    try:
        database = Path(thread_state["dataDir"]) / "checkpoints.sqlite3"
        if not _checkpoints_exist(database) or database.is_symlink():
            return False
        async with _checkpointer(database, thread_state) as saver:
            saved = await saver.aget_tuple(_config(thread_state))
        writes = (saved.pending_writes if saved is not None else None) or ()
        completed = {owner for owner, channel, _ in writes if channel not in ("__error__", "__interrupt__", "__resume__")}
        return any(channel == "__interrupt__" and owner not in completed for owner, channel, _ in writes)
    except Exception:
        return False


@asynccontextmanager
async def _factory_scope(agent, thread_state, access_context):
    """The graph a factory entry builds for this call, with the runtime native builds for `access_context`.

    The factory gets the bridge-owned Store: the same one a run uses for create_run and threads.update, and a
    read-only view for threads.read (an empty one when the Store file does not exist yet).
    """
    selected = _FACTORIES.get(agent)
    if selected is None:
        yield agent
        return
    async with AsyncExitStack() as stack:
        runtime = None
        if isinstance(selected[1], _RuntimeParameter):
            if access_context == "threads.read":
                try:
                    store = await stack.enter_async_context(_execution_store(agent, thread_state, read_only=True))
                except Exception:
                    store = _discovery_store()
            else:
                store = await stack.enter_async_context(_execution_store(agent, thread_state))
            runtime = _server_runtime(access_context, store,
                                      thread_state.get("context") if access_context == "threads.create_run" else None)
        graph = await stack.enter_async_context(_factory_graph(*selected, _config(thread_state), runtime))
        if graph is not agent:
            if agent in _STORE_TTL:
                _set_store_ttl(graph, _STORE_TTL[agent])
            _set_store_index(graph, _STORE_INDEX.get(agent))
            if runtime is not None and graph.store is None and access_context != "threads.read":
                graph = graph.copy(update={"store": runtime.store})
        yield graph


def _per_run_factory(stream):
    """Run (or replay) a factory entry on the graph its factory builds from this run's config."""
    from contextlib import aclosing
    from functools import wraps

    @wraps(stream)
    async def frames(agent, input, thread_state, **options):
        async with _factory_scope(agent, thread_state, await _run_access_context(thread_state)) as graph:
            async with aclosing(stream(graph, input, thread_state, **options)) as inner:
                async for frame in inner:
                    yield frame
    return frames


def _per_call_factory(access_context):
    """A state read (`threads.read`) or write (`threads.update`) of a factory entry builds the factory for that call."""
    from functools import wraps

    def decorate(function):
        @wraps(function)
        async def call(agent, thread_state, **options):
            async with _factory_scope(agent, thread_state, access_context) as graph:
                return await function(graph, thread_state, **options)
        return call
    return decorate


def _simulated_edges(builder, names, waiting, end):
    """Port of the pinned pregel/_draw.py edge discovery on the static StateGraph data.

    Native drawing runs the Pregel step loop on an empty state: every node's plain edges write their
    channels each time it runs, but a branch's or Command `ends` static writes fire only the first time
    that writer runs. A loop therefore stops after one lap and the last step decides the inferred END.
    Reads builder data only; no node, router or SDK drawing code runs. None when a shape is not modelled.
    """
    start = "__start__"
    plain, writers, joins = {}, {}, {}
    for source, target in builder.edges:
        if target != end:
            plain.setdefault(source, set()).add(("to", target))
    for sources, target in waiting:
        channel = ("join", tuple(sorted(sources)), target)
        joins[channel] = set(sources)
        for source in sources:
            plain.setdefault(source, set()).add(channel)
    for source, node in builder.nodes.items():
        ends = node.ends or ()
        pairs = list(ends.items()) if isinstance(ends, dict) else [(target, None) for target in ends]
        if pairs:
            writers.setdefault(source, []).append(("ends", [(target, text) for target, text in pairs]))
    for source, branches in builder.branches.items():
        for name, branch in branches.items():
            writers.setdefault(source, []).append((("branch", name), [(target, str(key)) for key, target in branch.ends.items()]))
    triggers = {}
    for channels in plain.values():
        for channel in channels:
            triggers.setdefault(channel[-1], set()).add(channel)
    for items in writers.values():
        for _, pairs in items:
            for target, _ in pairs:
                if target != end:
                    triggers.setdefault(target, set()).add(("to", target))
    edges, static_seen, sources, declared_writes = set(), set(), {}, {}
    deferred = {name for name, node in builder.nodes.items() if node.defer}
    all_triggers = {channel for channels in triggers.values() for channel in channels}
    held = set()
    seen = {channel: set() for channel in joins}
    tasks, step_sources = [start], {}
    for _ in range(251):
        if not tasks:
            break
        written, conditionals = {}, {}
        for task in tasks:
            values = {channel: task for channel in plain.get(task, ())}
            for ident, pairs in writers.get(task, ()):
                if (task, ident) in static_seen:
                    continue
                static_seen.add((task, ident))
                for target, text in pairs:
                    if target == end:
                        edges.add((task, end, True, text))
                        continue
                    channel = ("to", target)
                    conditionals[(task, channel)] = text
                    declared_writes.setdefault(task, set()).add((channel, True, text))
                    values[channel] = task
            written[task] = values
        step_sources = {}
        for task, values in written.items():
            found = {(channel, (task, channel) in conditionals, conditionals.get((task, channel))) for channel in values}
            step_sources[task] = found | declared_writes.get(task, set())
        sources.update(step_sources)
        by_trigger = {}
        for source, items in sources.items():
            for channel, cond, text in items:
                by_trigger.setdefault(channel, set()).add((source, cond, text))
        for task in tasks:
            for channel in {c for c in triggers.get(task, ()) if c[0] == "join"}:
                if seen[channel] == joins[channel]:
                    seen[channel] = set()  # consume: only a finished barrier starts over
        updated = set()
        for values in written.values():
            for channel, source in values.items():
                if channel[0] == "join":
                    if source not in seen[channel]:
                        seen[channel].add(source)
                        updated.add(channel)
                elif channel[-1] in deferred:
                    held.add(channel)  # LastValueAfterFinish: not available until finish()
                else:
                    updated.add(channel)
        for channel in joins:
            if channel[-1] in deferred:
                updated.discard(channel)  # NamedBarrierValueAfterFinish: only finish() makes it available
                if seen[channel] == joins[channel]:
                    held.add(channel)
        # Pregel's apply_writes: when no available channel that triggers a node was updated, this is tentatively the last
        # step and every channel is notified of finish, so the deferred nodes' channels become available.
        available = {channel for channel in updated if channel[0] != "join" or seen[channel] == joins[channel]}
        if held and available.isdisjoint(all_triggers):
            updated |= held
            held.clear()
        following = []
        for name in names:
            if name == start:
                continue
            fired = sorted((c for c in triggers.get(name, ()) if c in updated and (c[0] != "join" or seen[c] == joins[c])),
                           key=repr)
            if not fired:
                continue
            following.append(name)
            added = False
            for channel in fired:
                for source, cond, text in sorted(by_trigger.get(channel, ()), key=lambda item: (item[0], item[1], item[2] is None, item[2] or "")):
                    edges.add((source, name, cond, text))
                    if (channel, cond, text) in step_sources.get(source, set()):
                        added = True
                    else:
                        sources[source].discard((channel, cond, text))
            if not added:
                for source in step_sources:
                    edges.add((source, name, True, None))
        tasks = following
    return edges, step_sources


def _topology(graph):
    """Read only built StateGraph data; never call SDK drawing/writers or import."""
    def label(text, fallback):
        clean = " ".join("".join(char if char.isprintable() else " " for char in text).split())
        # Counting directly avoids a first-use codec import (and filesystem I/O).
        result, units = [], 0
        for char in clean:
            units += 2 if ord(char) > 0xffff else 1
            if units > 120:
                break
            result.append(char)
        return "".join(result) or fallback

    try:
        builder = graph.builder
        start, end = "__start__", "__end__"
        names = [start, *builder.nodes]
        if (list(graph.nodes) != names or len(names) > 256
                or any(type(name) is not str or not name.strip() or not name.isprintable()
                       or sum(2 if ord(char) > 0xffff else 1 for char in name) > 120 for name in names)):
            return None
        declared = set()
        for source, target in builder.edges:
            if target != end:  # attach_edge ignores END; draw_graph infers termini.
                declared.add((source, target, False, None))
        for source, node in builder.nodes.items():
            ends = node.ends or ()
            for target, text in (ends.items() if isinstance(ends, dict) else ((target, None) for target in ends)):
                if text is not None and type(text) is not str:
                    return None
                declared.add((source, target, True, text))
        for source, branches in builder.branches.items():
            for branch in branches.values():
                if not branch.ends:
                    return None  # No declared destinations: never execute the route to discover them.
                for key, target in branch.ends.items():
                    if type(key) not in (str, int, float, bool, type(None)):
                        return None  # Do not call a user's __str__ during discovery.
                    declared.add((source, target, True, str(key)))
        # A static branch write to the same channel makes a plain write conditional.
        conditional = {(source, target) for source, target, cond, _ in declared if cond}
        declared = {edge for edge in declared if edge[2] or edge[:2] not in conditional}
        waiting = [(sources, target) for sources, target in builder.waiting_edges if target != end]
        if (len(declared) + sum(len(sources) for sources, _ in waiting) > 1024
                or any(source not in names or target not in names + [end] for source, target, _, _ in declared)
                or any(not sources or target not in names or any(source not in names for source in sources)
                       for sources, target in waiting)):
            return None

        # A chain deeper than the SDK's own 250-step drawing limit is never drawn.
        depths = {start: 0}
        while True:
            size = len(depths)
            candidates = [(target, depths[source] + 1) for source, target, _, _ in declared
                          if source in depths and target != end]
            candidates += [(target, max(depths[source] for source in sources) + 1)
                           for sources, target in waiting if all(source in depths for source in sources)]
            for target, depth in candidates:
                if depth > 250:
                    return None
                depths.setdefault(target, depth)
            if len(depths) == size:
                break
        # The SDK finds edges by running its step loop on an empty state; reproduce that loop on the static data
        # (never run the SDK's drawing or any node or router).
        simulated = _simulated_edges(builder, names, waiting, end)
        if simulated is None:
            return None
        discovered, step_sources = simulated
        # Match pinned _draw.py: sorted discovered edges, first edge per pair,
        # then ordinary inferred termini (or a lone final task's conditional END).
        termini = {target for _, target, _, _ in discovered if target != end}.difference(
            source for source, _, _, _ in discovered)
        # Total order: a pair declared both with and without a routing label (node ends plus a
        # branch) keeps the labelled edge first instead of comparing None with str.
        ordered = sorted(discovered, key=lambda edge: (edge[0], edge[1], edge[2], edge[3] is None, edge[3] or ""))
        if termini:
            ordered += [(source, end, False, None) for source in sorted(termini)]
        elif not any(target == end for _, target, _, _ in discovered) and len(step_sources) == 1:
            ordered.append((next(iter(step_sources)), end, True, None))
        edges, seen = [], set()
        for source, target, cond, text in ordered:
            if (source, target) in seen:
                continue
            seen.add((source, target))
            if target == end and end not in names:
                names.append(end)
            text = text if type(text) is str and text != target else ""
            edges.append({"source": source, "target": target, "conditional": cond,
                          "label": label(text, target) if text or cond else None})
        if len(names) > 256 or len(edges) > 1024:
            return None
        return {"schema": "langgraph-root/1", "nodes": [{"id": name, "label": label(name, name)} for name in names],
                "edges": edges}
    except Exception:
        # Visualization is optional: unsupported data must not disable an export.
        return None


def _group_schemas(subgraph):
    """A compiled subgraph's own input, output, state, config and context JSON schemas, as langgraph_api's
    assistants subgraphs answer builds them; a schema that cannot be rendered or is over the bound is left out."""
    import warnings

    schemas = _schemas(subgraph, False)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            context = subgraph.get_context_jsonschema()
        text = json.dumps(context, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
        if isinstance(context, dict) and len(text.encode("utf-8")) <= SCHEMA_BYTES_MAX:
            schemas["context"] = json.loads(text)
    except Exception:
        pass
    return schemas


GROUPS_NODES_MAX = 2048  # Whole nested picture (root included); the root graph alone keeps its own 256 / 1024 bound.
GROUPS_EDGES_MAX = 8192


def _with_groups(graph, topology):
    """Add optional nested groups: each compiled subgraph node's own root graph, ids qualified
    `parent:child` as LangGraph's xray drawing does (langchain_core Graph.extend's prefix). Reads
    the compiled nodes' subgraphs (as Pregel.get_subgraphs does) without calling SDK code. Groups past
    depth 8 are left out; a whole picture over GROUPS_NODES_MAX nodes / GROUPS_EDGES_MAX edges keeps only the root graph."""
    from langgraph.graph.state import CompiledStateGraph

    if topology is None:
        return None
    # One whole-picture budget, spent as groups are built, so a reused subgraph never multiplies the walk.
    budget, drawn, group_schemas = [GROUPS_NODES_MAX - len(topology["nodes"]), GROUPS_EDGES_MAX - len(topology["edges"])], {}, {}

    def groups(parent, prefix, depth):
        found = []
        if depth > 8:
            return found
        for name, node in parent.nodes.items():
            subgraphs = getattr(node, "subgraphs", None)
            subgraph = subgraphs[0] if subgraphs else None
            if not isinstance(subgraph, CompiledStateGraph) or _is_functional(subgraph):
                continue
            if id(subgraph) not in drawn:
                drawn[id(subgraph)] = _topology(subgraph)
            child, qualified = drawn[id(subgraph)], prefix + name
            if child is None or any(sum(2 if ord(char) > 0xffff else 1 for char in qualified + ":" + item["id"]) > 120
                                    for item in child["nodes"]):
                continue  # An undrawable subgraph stays one root node, as today.
            budget[0] -= len(child["nodes"])
            budget[1] -= len(child["edges"])
            if budget[0] < 0 or budget[1] < 0:
                raise OverflowError("nested topology exceeds the whole-picture bound")
            group = {"id": qualified,
                     "nodes": [{"id": qualified + ":" + item["id"], "label": item["label"]} for item in child["nodes"]],
                     "edges": [{**edge, "source": qualified + ":" + edge["source"], "target": qualified + ":" + edge["target"]}
                               for edge in child["edges"]]}
            if id(subgraph) not in group_schemas:
                group_schemas[id(subgraph)] = _group_schemas(subgraph)
            if group_schemas[id(subgraph)]:
                group["schemas"] = group_schemas[id(subgraph)]
            nested = groups(subgraph, qualified + ":", depth + 1)
            if nested:
                group["groups"] = nested
            found.append(group)
        return found

    try:
        found = groups(graph, "", 1)
    except Exception:
        return topology  # Over the bound or unsupported: nested pictures are optional, the root graph stays.
    return {**topology, "groups": found} if found else topology


def find(module: ModuleType) -> tuple[Found, ...]:
    from langgraph.graph.state import CompiledStateGraph

    found, seen = [], set()
    for name, graph in sorted(vars(module).items()):
        if (name.startswith("_") or id(graph) in seen
                or not (isinstance(graph, CompiledStateGraph) or _is_functional(graph))):
            continue
        found.append(select(module, name))
        seen.add(id(graph))
    return tuple(found)


def _text(message):
    content = getattr(message, "content", None)
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(block["text"] for block in content if isinstance(block, dict)
                       and block.get("type") == "text" and isinstance(block.get("text"), str))
    return ""


def _json_state(value):
    from pydantic import BaseModel

    def model_data(item):
        if isinstance(item, BaseModel):
            return item.model_dump(mode="json")
        raise TypeError("Graph state must be JSON-compatible")
    return json.loads(json.dumps(value, default=model_data, allow_nan=False))


def _same_pause(left, right):
    # Compare the actual wire values, not Python's True == 1 or object identity.
    try:
        return (left.id == right.id and
                json.dumps(_json_state(left.value), sort_keys=True, allow_nan=False) ==
                json.dumps(_json_state(right.value), sort_keys=True, allow_nan=False))
    except (AttributeError, TypeError, ValueError):
        return False


def _checkpoint_matches(checkpoint, current, namespace):
    if checkpoint is None:
        return False
    saved = checkpoint.config["configurable"]
    return (saved.get("thread_id") == current.get("thread_id")
            and saved.get("checkpoint_ns") == current.get("checkpoint_ns") == namespace
            and saved.get("checkpoint_id") == current.get("checkpoint_id") == checkpoint.checkpoint.get("id"))

def _event_frame(event, content_lane):
    # Match bootstrap's ensure_ascii encoding, with room for SSE framing below
    # the client's 8 MiB pending-text guard. This bounds wire size, not peak RAM.
    limit = 8 * 1024 * 1024 - 1024
    # Graph code chooses run names and tags (possibly from input): they are content
    # labels, so the metadata-only lane keeps protocol event classes and run IDs.
    keys = ("event", "name", "run_id", "parent_ids", "tags") if content_lane else ("event", "run_id", "parent_ids")
    envelope = {key: event[key] for key in keys}
    envelope["data"] = None
    if not content_lane:
        envelope["dataRedacted"] = True
    else:
        try:
            envelope["data"] = _json_state(event.get("data"))
        except (TypeError, ValueError, RecursionError):
            envelope["dataUnavailable"] = True
    frame = {"kind": "custom", "name": "langgraph.events", "data": envelope}
    try:
        size = len(json.dumps(frame, allow_nan=False).encode())
    except (TypeError, ValueError, RecursionError):
        if envelope["data"] is None:
            raise  # Identity encoding errors stay explicit.
        envelope["data"] = None
        envelope["dataUnavailable"] = True
        size = 0
    if size > limit:
        envelope["data"] = None
        envelope["dataTruncated"] = True
    if len(json.dumps(frame, allow_nan=False).encode()) > limit:
        raise ValueError("LangGraph event identity exceeds the bridge frame limit")
    return frame


def _masked_event(event):
    """The `events` frame's view of an event: a root `debug` or `checkpoints` stream chunk is masked exactly like the debug frames.

    LangGraph's checkpoint/task debug parts echo the invocation's `configurable` (so `langgraph_auth_` keys and any caller
    value). The `events` stream carries those parts inside `on_chain_stream` chunks, so they take the same mask
    (`_masked_debug_part`) before they reach a frame; a malformed part becomes null.
    """
    if event.get("event") != "on_chain_stream" or not isinstance(event.get("data"), dict):
        return event
    chunk = event["data"].get("chunk")
    if isinstance(chunk, (tuple, list)) and len(chunk) == 3 and chunk[1] == "debug":
        return {**event, "data": {**event["data"], "chunk": [chunk[0], "debug", _masked_debug_part(chunk[2])]}}
    if isinstance(chunk, (tuple, list)) and len(chunk) == 3 and chunk[1] == "checkpoints":
        part = chunk[2]
        return {**event, "data": {**event["data"], "chunk": [chunk[0], "checkpoints", _masked_checkpoint_payload(part) if isinstance(part, dict) else None]}}
    return event


async def _native_events(graph, input, config, content_lane, **options):
    # Root stream chunks are the original astream tuples. Consume one execution,
    # not a second graph run alongside the callbacks, and retain legacy mapping.
    from uuid import uuid4

    # The invoked graph may already have a trace parent; ancestry is not identity.
    root = uuid4()
    events = graph.astream_events(input, config={**config, "run_id": root}, version="v2", **options)
    try:
        async for event in events:
            yield (), "events", _event_frame(_masked_event(event), content_lane)
            if event["event"] == "on_chain_stream" and event["run_id"] == str(root):
                yield event["data"]["chunk"]
    finally:
        await events.aclose()



def _root_interrupt_task(snapshot, checkpoint, namespace=""):
    pending = [task for task in snapshot.tasks if task.interrupts]
    if len(pending) != 1 or len(pending[0].interrupts) != 1:
        return None
    task = pending[0]
    # Hidden, runtime-created children can also leave state=None. It is not origin proof.
    if task.state is not None:
        return None
    if not _checkpoint_matches(checkpoint, snapshot.config["configurable"], namespace):
        return None
    # Pinned SDK Interrupt.id hashes its full task namespace. A propagated child
    # pause cannot pass as a pause originating in this node.
    prefix = namespace + "|" if namespace else ""
    pause_id = task.interrupts[0].id
    writes = checkpoint.pending_writes or ()
    for task_id, channel, pauses in writes:
        if (task_id == task.id and channel == "__interrupt__" and isinstance(pauses, (tuple, list))
                and len(pauses) == 1 and _same_pause(pauses[0], task.interrupts[0])
                and pause_id == _pause_id(f"{prefix}{task.name}:{task_id}", task_id, writes)):
            return task
    return None


def _pause_id(ns, task_id, writes):
    from xxhash import xxh3_128_hexdigest

    # Pinned SDK _interrupt_id: a later interrupt() in the same task is keyed by how
    # many answers that task already holds (its __resume__ write), so the second
    # pause of one node is ns|1, the third ns|2; with no answers it is the bare ns.
    answered = 0
    for write_task, channel, value in writes:
        if write_task == task_id and channel == "__resume__" and isinstance(value, list):
            answered = len(value)
    return xxh3_128_hexdigest((f"{ns}|{answered}" if answered else ns).encode())


def _persisted_pull_nodes(checkpoint):
    """Pinned StateGraph PULL triggers only; never reconstruct an executable graph."""
    saved = checkpoint.checkpoint
    values, versions, seen = saved["channel_values"], saved["channel_versions"], saved["versions_seen"]
    if saved.get("pending_sends") or any(key in values for key in ("__start__", "__pregel_tasks")):
        return None
    # State channels are not scheduling evidence. Unknown control channels (in
    # particular ready join/barrier channels) must not look like an empty schedule.
    # Refuse even a consumed unsupported control shape rather than guess readiness.
    # __interrupt__ is the SDK's resume watermark over ALL channel versions, not
    # a node's trigger subscription. Counting it makes ordinary state channels
    # look like unknown controls in a successfully resumed/completed child head.
    triggers = {channel for node, channels in seen.items() if node not in ("__input__", "__interrupt__")
                for channel in channels}
    names = []
    for channel in values:
        if not channel.startswith("branch:to:"):
            if ":" in channel or channel in triggers:
                return None
            continue
        name = channel[len("branch:to:"):]
        current, consumed = versions.get(channel), seen.get(name, {}).get(channel)
        if (not name or name == "__start__" or ":" in name or "|" in name
                or not isinstance(current, str)
                or consumed is not None and (not isinstance(consumed, str) or current <= consumed)):
            return None
        names.append(name)
    return tuple(names)


def _active_interrupt_tasks(snapshot, checkpoint):
    completed = {task_id for task_id, channel, _ in checkpoint.pending_writes or ()
                 if channel not in ("__error__", "__interrupt__", "__resume__")}
    return tuple(task for task in snapshot.tasks if task.interrupts and task.id not in completed)


def _command_write(owner, path):
    """A Command(update/goto) the SDK recorded on this checkpoint: the null task, no path. Not a sibling."""
    return owner == "00000000-0000-0000-0000-000000000000" and path == ""


async def _runtime_pause_origin(saver, checkpoint, task, snapshot, ancestors, others=()):
    """Prove one propagated pause from namespace heads and their persisted writers."""
    # This proof trusts the bridge's own checkpoint database: it rejects
    # inconsistent/ambiguous records, not records forged by code with write access.
    # No SDK version gate: every structural check below must hold, so an install
    # whose persisted shape differs refuses instead of misrouting an answer.
    if task.state is not None or tuple(task.path) != ("__pregel_pull", task.name):
        return False
    pause = task.interrupts[0]
    thread = checkpoint.config["configurable"]["thread_id"]
    namespace = checkpoint.config["configurable"]["checkpoint_ns"]
    chain, visited = dict(ancestors), set()
    selection = snapshot.config["configurable"].get("checkpoint_map", {})
    # Only namespace HEADS participate. Never search history for a matching value,
    # and never infer completion from the empty snapshot of a throwaway graph.
    for depth in range(64):
        identity = checkpoint.config["configurable"]["checkpoint_id"]
        anchor = (thread, namespace, identity)
        if (anchor in visited or not _checkpoint_matches(checkpoint, {
                "thread_id": thread, "checkpoint_ns": namespace, "checkpoint_id": identity}, namespace)
                or checkpoint.metadata.get("parents") != chain or not isinstance(selection, dict)
                or any(key in selection and selection[key] != value
                       for key, value in {**chain, namespace: identity}.items())):
            return False
        visited.add(anchor)
        writes = checkpoint.pending_writes or ()
        # aget_tuple preserves task_id but drops task_path. Read this checkpoint's
        # paths through the SAME saver, including independently bound completions.
        rows = [row async for row in _saver_rows(
            saver, "SELECT task_id, task_path, channel FROM writes WHERE thread_id=? AND checkpoint_ns=? AND checkpoint_id=?",
            "SELECT task_id, task_path, channel FROM checkpoint_writes WHERE thread_id=%s AND checkpoint_ns=%s AND checkpoint_id=%s",
            (_scoped_thread(saver, thread), namespace, identity))]
        # At the root only, a resumed sibling that completed in this superstep keeps its old
        # interrupt write beside its completion writes. Exclude those owners before requiring
        # one active interrupt writer; the sibling binding below still proves each of them.
        # Other simultaneously pending tasks (each proven by its own origin proof) are excluded the
        # same way: their interrupt writers and scheduled triggers are not this chain's.
        finished = (({owner for owner, path, channel in rows
                      if channel not in ("__error__", "__interrupt__", "__resume__")
                      and not _command_write(owner, path)} - {task.id})
                    | {other.id for other in others}
                    if depth == 0 else set())
        interrupts = [(writer, value) for writer, channel, value in writes
                      if channel == "__interrupt__" and writer not in finished]
        if (len(interrupts) != 1 or not isinstance(interrupts[0][1], (list, tuple))
                or len(interrupts[0][1]) != 1 or not _same_pause(interrupts[0][1][0], pause)
                or any(channel == "__error__" for _, channel, _ in writes)):
            return False
        writer = interrupts[0][0]
        interrupt_rows = [(owner, path) for owner, path, channel in rows
                          if channel == "__interrupt__" and owner not in finished]
        if (len(interrupt_rows) != 1 or interrupt_rows[0][0] != writer
                or not isinstance(interrupt_rows[0][1], str)
                or not interrupt_rows[0][1].startswith("~__pregel_pull, ")):
            return False
        name = interrupt_rows[0][1][len("~__pregel_pull, "):]
        scheduled = _persisted_pull_nodes(checkpoint)
        if depth == 0 and scheduled is not None:
            # The root SDK snapshot independently binds sibling task IDs/paths.
            # A completed sibling still has a trigger in this superstep; do not
            # mistake it for another active runtime chain (including no-output nodes).
            tasks = {sibling.id: sibling for sibling in snapshot.tasks}
            completed = set()
            for owner, path, channel in rows:
                if channel in ("__error__", "__interrupt__", "__resume__") or _command_write(owner, path):
                    continue
                sibling = tasks.get(owner)
                if (sibling is None or sibling.name not in scheduled or owner == writer
                        or tuple(sibling.path) != ("__pregel_pull", sibling.name)
                        or path != f"~__pregel_pull, {sibling.name}"):
                    return False
                completed.add(sibling.name)
            scheduled = tuple(node for node in scheduled
                              if node not in completed and node not in {other.name for other in others})
        if (not writer or not isinstance(writer, str) or scheduled != (name,)
                or depth == 0 and (writer, name) != (task.id, task.name)
                or any(owner == writer and channel not in ("__interrupt__", "__resume__")
                       for owner, channel, _ in writes)):
            return False
        answers = [value for owner, channel, value in writes if owner == writer and channel == "__resume__"]
        if len(answers) > 1 or any(not isinstance(value, list) for value in answers):
            return False
        task_namespace = (namespace + "|" if namespace else "") + f"{name}:{writer}"
        # Only the leaf's LOCAL answers participate in the native interrupt ID.
        if depth and pause.id == _pause_id(task_namespace, writer, writes):
            return True
        chain[namespace] = identity
        # Discover only this writer's immediate invocation namespaces, not older
        # checkpoint IDs or arbitrary same-value children. Numeric suffixes are
        # the pinned SDK's repeated-call ordinals; gaps/aliases/extra heads refuse.
        prefix = task_namespace + "|"
        # Separate equality from the prefix range so the composite checkpoint
        # index bounds BOTH lookups, rather than scanning unrelated thread history.
        namespaces = {row[0] async for row in _saver_rows(
            saver, "SELECT checkpoint_ns FROM checkpoints WHERE thread_id=? AND checkpoint_ns=? LIMIT 1",
            "SELECT checkpoint_ns FROM checkpoints WHERE thread_id=%s AND checkpoint_ns=%s LIMIT 1",
            (_scoped_thread(saver, thread), task_namespace))}
        # '}' follows '|' in SQLite's BINARY collation (Postgres: COLLATE "C"). Descendant task
        # namespaces are inside these bounds but are not immediate ordinals.
        # Stream the bounded subtree; cap actual invocation heads, not rows
        # that happen to precede those heads in namespace order.
        async for row in _saver_rows(
                saver, "SELECT DISTINCT checkpoint_ns FROM checkpoints WHERE thread_id=? AND checkpoint_ns>=? AND checkpoint_ns<?",
                'SELECT DISTINCT checkpoint_ns FROM checkpoints WHERE thread_id=%s AND checkpoint_ns COLLATE "C">=%s '
                'AND checkpoint_ns COLLATE "C"<%s', (_scoped_thread(saver, thread), prefix, task_namespace + "}")):
            ordinal = row[0][len(prefix):]
            if ordinal and ordinal.isascii() and ordinal.isdecimal():
                namespaces.add(row[0])
                if len(namespaces) > 64:
                    return False
        expected = [task_namespace + (f"|{index}" if index else "") for index in range(len(namespaces))]
        if not expected or len(expected) > 64 or namespaces != set(expected):
            return False
        next_child = None
        for index, child_ns in enumerate(expected):
            lookup = {"thread_id": thread, "checkpoint_ns": child_ns}
            child = await saver.aget_tuple({"configurable": lookup})
            if child is None:
                return False
            child_id = child.config["configurable"].get("checkpoint_id")
            if (not _checkpoint_matches(child, {**lookup, "checkpoint_id": child_id}, child_ns)
                    or child.metadata.get("parents") != chain
                    or child_ns in selection and selection[child_ns] != child_id):
                return False
            if any(channel == "__interrupt__" for _, channel, _ in child.pending_writes or ()):
                # An interrupted invocation must be the sole, LAST active call.
                # A resume write alone is not a persisted completed invocation.
                if index != len(expected) - 1:
                    return False
                next_child = child
            elif (child.pending_writes or _persisted_pull_nodes(child) != ()
                  or child.metadata.get("source") != "loop" or child.metadata.get("step", -1) < 0):
                return False  # Only a persisted completed call can precede an ordinal.
        if next_child is None:
            return False
        checkpoint, namespace = next_child, expected[-1]
    return False


def _declared_message_namespace(graph, namespace):
    """Every namespace segment must enter a declared child, not a runtime graph."""
    for part in namespace:
        graph = dict(graph.get_subgraphs()).get(part.partition(":")[0])
        if graph is None:
            return False
    return True


def _declared_child_namespace(task, checkpoint, nested, namespace):
    """Shared run/copy binding of a declared parent writer to its propagated pause."""
    if not hasattr(nested, "tasks"):
        return None
    prefix = namespace + "|" if namespace else ""
    # An inherited-checkpointer child lives at `name:task id`; a checkpointer=True child at its bare, stable `name`.
    actual = nested.config["configurable"].get("checkpoint_ns")
    child_namespace = f"{prefix}{task.name}:{task.id}"
    if actual != child_namespace:
        child_namespace = f"{prefix}{task.name}"
        if actual != child_namespace:
            return None
    for task_id, channel, pauses in checkpoint.pending_writes or ():
        if (task_id == task.id and channel == "__interrupt__" and isinstance(pauses, (tuple, list))
                and len(pauses) == len(task.interrupts)
                and all(_same_pause(left, right) for left, right in zip(pauses, task.interrupts))):
            return child_namespace
    return None


# Set when a pause proof ran out of time. Running out of time decides nothing: the request answers a retryable error and leaves the thread
# as it was (no refusal marker, no write), unlike an unprovable pause, which is refused.
_PROOF_UNDECIDED = ContextVar("omega_pause_proof_undecided", default=False)


def _proof_ran_out_of_time():
    _PROOF_UNDECIDED.set(True)
    return False


_PAUSE_PROOF_TIMEOUT_MESSAGE = "The LangGraph pause could not be checked in time; nothing was changed, so the same request can be sent again"


class _PublicValueError(ValueError):
    """A refusal whose message may be shown as is (it names no value from the request)."""


# How long the pause proof may walk back through consecutive native update heads of one namespace. There is no count cap: natively
# any number of edits stack at one pause. Each edit is one request, bounded by the request-size and 30 s time limits of its own
# call, so the walk is bounded by the time it is given, which stays under the Studio client's 30 s request timeout. One request has
# one such budget for the proofs made before the graph runs, shared by every level of a nested proof and by every pre-run proof (a
# root edit proves its pause as a resume would, then again on its own selection). A pause decided after the graph ran starts a budget
# of its own. A pre-run walk that runs out of time answers pause_proof_timeout (nothing is written, no refusal is recorded) and the
# same request can be sent again; it is decided once it has the time.
_EDIT_CHAIN_WALK_SECONDS = 20.0

# The request's one pre-run proof deadline: set by its first walk, cleared when the graph starts and when the next request starts.
_PROOF_DEADLINE = ContextVar("omega_pause_proof_deadline", default=None)


class _UnknownStateNode(ValueError):
    """A state edit named a node the graph does not declare. The message names no value from the request."""

    def __init__(self):
        super().__init__("Unknown LangGraph state edit node")


class _PauseProofUndecided(ValueError):
    """The pause proof of an edit ran out of time: the request answers the retryable pause_proof_timeout, not a refusal."""


def _shortened_budget(name, budget):
    """A test seam can only SHORTEN a budget. It is read as a whole number of seconds written in ASCII digits; anything else is ignored."""
    seam = os.environ.get(name, "")
    return min(budget, float(int(seam))) if re.fullmatch(r"[0-9]{1,6}", seam, re.ASCII) else budget


async def _edited_child_pause(root, child, task, nested, saver, child_namespace, chain, simulated=None, pretend=None, deadline=None):
    """A subgraph head that is a chain of native update children of the checkpoint the pause came from.

    update_state on a subgraph namespace (see _edit_subgraph_state) leaves the root head, and its
    persisted pause, untouched; the namespace's head moves to an update checkpoint whose parent is the paused
    one, and a further edit at the same pause adds another update head on top. The pause is still answerable
    at the root exactly like in the SDK. The walk goes back through consecutive update heads of this namespace
    (bounded by _EDIT_CHAIN_WALK_SECONDS, not by a count) and stops at the first checkpoint that proves the same pause by the ordinary
    declared-child rules; any other checkpoint kind ends the walk without a proof, so an unprovable pause is not admitted.
    `pretend` carries edits that are not written into every proof made on the way, and `deadline` is the one budget of the request's pre-run proofs (a pause decided after the graph ran has its own).
    """
    if simulated is not None:
        # An edit not yet written: the update child that update_state would add under `simulated`, so the proof runs before any write.
        head = SimpleNamespace(metadata={"source": "update"}, config=simulated.config, parent_config=simulated.config)
    else:
        head = await saver.aget_tuple(nested.config)
    # Test-only: starves the walk to prove an exhausted budget is undecided without a write (see _shortened_budget).
    if deadline is None:
        deadline = _PROOF_DEADLINE.get()
        if deadline is None:
            deadline = monotonic() + _shortened_budget("LANGGRAPH_BRIDGE_TEST_EDIT_CHAIN_WALK_SECONDS", _EDIT_CHAIN_WALK_SECONDS)
            _PROOF_DEADLINE.set(deadline)
    edited = False
    while monotonic() < deadline:
        if head is not None and head.metadata.get("source") != "update":
            # The chain of edits ends at an ordinary checkpoint of this namespace that is not the pause itself: a fork of the
            # namespace's own history. The pause is then the sibling branch that descends from this checkpoint.
            return edited and await _forked_child_pause(root, child, task, saver, child_namespace, chain, head, deadline, pretend)
        if (head is None or head.parent_config is None
                or head.parent_config["configurable"].get("checkpoint_ns") != child_namespace):
            return False
        edited = True
        # The SDK resolves a namespace's state from the root graph, whatever the namespace's depth.
        parent_snapshot = await root.aget_state(head.parent_config, subgraphs=True)
        parent = await _interrupt_task(child, parent_snapshot, saver, child_namespace, ancestors=chain, root=root,
                                       pretend=pretend, deadline=deadline)
        if parent is not None:
            return _same_pause(parent.interrupts[0], task.interrupts[0])
        head = await saver.aget_tuple(head.parent_config)
    return _proof_ran_out_of_time()


async def _forked_child_pause(root, child, task, saver, child_namespace, chain, fork, deadline, pretend=None):
    """The pause of a namespace whose head was forked by an edit at one of its own earlier checkpoints.

    update_state at a historical checkpoint of a namespace (see _edit_subgraph_state) writes a child of that checkpoint, so the
    namespace's head is a chain of update checkpoints under `fork`, while the pause the root persisted belongs to another branch.
    The pause is still the root's to answer, as in the SDK, when a checkpoint of THIS namespace that descends from `fork` proves the
    same pause by the ordinary declared-child rules. Any other shape (no such checkpoint, a pause that does not match) is refused, so
    an unprovable pause is not admitted. Running out of time is not a refusal: it is undecided (see _PROOF_UNDECIDED).
    """
    # Test-only: starves this walk alone, to prove an exhausted budget inside it is undecided (see _shortened_budget).
    seam = _shortened_budget("LANGGRAPH_BRIDGE_TEST_FORK_WALK_SECONDS", float("inf"))
    if seam != float("inf"):
        deadline = min(deadline, monotonic() + seam)
    base = {"configurable": {**{key: value for key, value in fork.config["configurable"].items() if key != "checkpoint_id"},
                             "checkpoint_ns": child_namespace}}
    live = task.interrupts[0]
    parents = {}
    candidates = []
    async with aclosing(saver.alist(base)) as entries:
        async for entry in entries:
            if monotonic() >= deadline:
                return _proof_ran_out_of_time()
            identity = entry.config["configurable"]["checkpoint_id"]
            parents[identity] = (entry.parent_config or {}).get("configurable", {}).get("checkpoint_id")
            # Only a checkpoint that holds the live pause can prove it; keep its config, not the whole tuple.
            if entry.metadata.get("source") != "update" and any(
                    channel == "__interrupt__" and isinstance(pauses, (tuple, list))
                    and any(_same_pause(pause, live) for pause in pauses)
                    for _task_id, channel, pauses in entry.pending_writes or ()):
                candidates.append(entry.config)
    target = fork.config["configurable"]["checkpoint_id"]
    for config in candidates:
        identity = config["configurable"]["checkpoint_id"]
        if identity == target:
            continue
        # One walk up the parent links of this candidate, checking the time on every step.
        steps = 0
        while identity is not None and identity != target and steps <= len(parents):
            if monotonic() >= deadline:
                return _proof_ran_out_of_time()
            identity, steps = parents.get(identity), steps + 1
        if identity != target:
            continue
        if monotonic() >= deadline:
            return _proof_ran_out_of_time()
        snapshot = await root.aget_state(config, subgraphs=True)
        proved = await _interrupt_task(child, snapshot, saver, child_namespace, ancestors=chain, root=root, pretend=pretend, deadline=deadline)
        if proved is not None and _same_pause(proved.interrupts[0], live):
            return True
    return False


async def _interrupt_task(graph, snapshot, saver, namespace="", *, allow_runtime=False, ancestors=(), root=None,
                          only=None, others=(), pretend=None, deadline=None):
    root = graph if root is None else root
    checkpoint = await saver.aget_tuple(snapshot.config)
    if not _checkpoint_matches(checkpoint, snapshot.config["configurable"], namespace):
        return None
    pending = _active_interrupt_tasks(snapshot, checkpoint)
    if only is not None:
        # One of several simultaneous pauses: prove it alone, with its siblings excluded.
        pending = tuple(task for task in pending if task.id == only.id)
    root_task = _root_interrupt_task(snapshot._replace(tasks=pending), checkpoint, namespace)
    if root_task is not None:
        return root_task
    if len(pending) != 1 or len(pending[0].interrupts) != 1:
        return None
    task = pending[0]
    child = dict(graph.get_subgraphs()).get(task.name)
    nested = task.state
    if child is not None:
        # A contradictory declared-child snapshot is never bypassed by the runtime
        # fallback. Carry its exact checkpoints into any later opaque child proof.
        child_namespace = _declared_child_namespace(task, checkpoint, nested, namespace)
        if child_namespace is None:
            return None
        chain = {**dict(ancestors), namespace: checkpoint.config["configurable"]["checkpoint_id"]}
        if pretend is not None and child_namespace in pretend:
            # The proof of an edit not yet written: this namespace's head would be an update child of the selected checkpoint.
            return task if await _edited_child_pause(root, child, task, nested, saver, child_namespace, chain,
                                                     simulated=pretend[child_namespace], pretend=pretend, deadline=deadline) else None
        leaf = await _interrupt_task(child, nested, saver, child_namespace,
                                     allow_runtime=allow_runtime, ancestors=chain, root=root, pretend=pretend, deadline=deadline)
        if leaf is not None and _same_pause(leaf.interrupts[0], task.interrupts[0]):
            return task
        if leaf is None and await _edited_child_pause(root, child, task, nested, saver, child_namespace, chain,
                                                      pretend=pretend, deadline=deadline):
            return task
        return None
    if allow_runtime:
        import sqlite3

        try:
            if await _runtime_pause_origin(saver, checkpoint, task, snapshot, ancestors, others):
                return task
        except (sqlite3.Error, AttributeError, KeyError, TypeError, ValueError):
            # Malformed/missing persisted proof is a refusal, never partial admission.
            pass
    return None


async def _proved_tasks(graph, snapshot, saver, namespace="", *, allow_runtime=False, ancestors=(), depth=0):
    """Every active pause of one snapshot, each proven to originate where the SDK says, or None.

    Several tasks can pause together at any level (parallel branches, Send fan-out, a subgraph holding
    parallel pauses). One unproven origin refuses the whole set, so nothing is published or resumed partly.
    A root node proves itself by its namespace hash; a declared subgraph by its own child snapshot,
    recursively, whose pauses must be exactly the ones it propagated; a runtime-created child only by
    the runtime proof, when allow_runtime is set and it is the only pending task.
    """
    if depth > 16:
        return None
    checkpoint = await saver.aget_tuple(snapshot.config)
    if checkpoint is None or not _checkpoint_matches(checkpoint, snapshot.config["configurable"], namespace):
        return None
    pending = _active_interrupt_tasks(snapshot, checkpoint)
    if not pending:
        return None
    children = dict(graph.get_subgraphs())
    chain = {**dict(ancestors), namespace: checkpoint.config["configurable"]["checkpoint_id"]}
    for task in pending:
        alone = snapshot._replace(tasks=(task,))
        if _root_interrupt_task(alone, checkpoint, namespace) is not None:
            continue
        child, nested = children.get(task.name), task.state
        if child is not None:
            child_namespace = _declared_child_namespace(task, checkpoint, nested, namespace)
            if child_namespace is None:
                return None
            leaves = await _proved_tasks(child, nested, saver, child_namespace, allow_runtime=allow_runtime,
                                         ancestors=chain, depth=depth + 1)
            leaf_pauses = [pause for leaf in leaves or () for pause in leaf.interrupts]
            if (leaves is None or len(leaf_pauses) != len(task.interrupts)
                    or not all(any(_same_pause(pause, own) for own in task.interrupts) for pause in leaf_pauses)):
                return None
            continue
        # The runtime proof is for one pause per task. Beside siblings it is proven with them excluded
        # (their own origin proofs bind them), so a mixed set is published whole or not at all.
        if allow_runtime and len(task.interrupts) == 1:
            import sqlite3

            try:
                if await _runtime_pause_origin(saver, checkpoint, task, snapshot, ancestors,
                                               tuple(other for other in pending if other.id != task.id)):
                    continue
            except (sqlite3.Error, AttributeError, KeyError, TypeError, ValueError):
                pass
        return None
    return pending


async def _replay_interrupt_tasks(graph, snapshot, saver, *, allow_runtime=False):
    """Pending pauses of a replay: the lone-origin proof, else every pause proven together."""
    single = await _interrupt_task(graph, snapshot, saver, allow_runtime=allow_runtime)
    if single is not None:
        return (single,)
    paused = [task for task in snapshot.tasks if task.interrupts]
    if len(paused) > 1 or any(len(task.interrupts) > 1 for task in paused):
        return await _proved_tasks(graph, snapshot, saver, allow_runtime=allow_runtime) or ()
    return ()


async def _interrupt_tasks(graph, snapshot, saver, *, allow_runtime=False):
    checkpoint = await saver.aget_tuple(snapshot.config)
    if checkpoint is None:
        return ()
    # Partial resumes can leave a completed sibling's old interrupt write in the
    # same superstep. Match SDK completion semantics, including no-output nodes.
    pending = _active_interrupt_tasks(snapshot, checkpoint)
    if len(pending) == 1 and len(pending[0].interrupts) == 1:
        # Keep the complete SDK task snapshot for runtime completion binding.
        task = await _interrupt_task(graph, snapshot, saver, allow_runtime=allow_runtime)
        return (task,) if task is not None else ()
    # Several pending tasks, or one subgraph task holding several pauses: prove EVERY
    # origin before publishing any ID.
    proved = await _proved_tasks(graph, snapshot, saver, allow_runtime=allow_runtime) if pending else None
    return proved or ()


def _functional_task_names(graph):
    """Only exact SDK @task objects in the entry function's defining module."""
    from langgraph.func import _TaskFunction

    node = next(iter(graph.nodes.values()))
    bound = node.bound
    function = getattr(bound, "func", None) or getattr(bound, "afunc", None)
    module = sys.modules.get(getattr(function, "__module__", None))
    if not isinstance(module, ModuleType):
        return ()
    names = {getattr(value, "name", None) or getattr(value, "__name__", None)
             for value in vars(module).values() if type(value) is _TaskFunction}
    if (len(names) > 64 or any(not isinstance(name, str) or not name or len(name) > 200
                              or not name.isprintable() or ":" in name or "|" in name for name in names)):
        return ()
    return tuple(sorted(names))


async def _functional_interrupt_tasks(snapshot, saver, graph):
    """Recover a unique native entrypoint/@task namespace, without any sidecar.

    The root snapshot identifies the entry task. Every ancestor of a suspended
    @task writes the SAME interrupt ID to the root checkpoint, but those durable
    rows contain IDs, not names or ordering. Enumerate bounded assignments of
    module-declared task names to those writers and require exactly one native
    namespace hash, including the leaf task's own resume count. A hidden child,
    missing ancestry, ambiguity or an excessive search is refused, not guessed.
    """
    checkpoint = await saver.aget_tuple(snapshot.config)
    if checkpoint is None or len(snapshot.tasks) != 1:
        return ()
    current, saved = snapshot.config["configurable"], checkpoint.config["configurable"]
    if (current.get("checkpoint_ns", "") or saved.get("checkpoint_ns", "")
            or current.get("thread_id") != saved.get("thread_id")
            or current.get("checkpoint_id") != saved.get("checkpoint_id")):
        return ()
    entry = snapshot.tasks[0]
    writes = checkpoint.pending_writes or ()
    completed = {task_id for task_id, channel, _ in writes
                 if channel in ("__return__", "__end__", "__previous__")}
    if (entry.id in completed or entry.state is not None or entry.name not in graph.nodes
            or not entry.interrupts or len(entry.interrupts) > 64):
        return ()
    names = _functional_task_names(graph)
    proven = {}
    for pause in entry.interrupts:
        writers = {task_id for task_id, channel, pauses in writes
                   if channel == "__interrupt__" and isinstance(pauses, (tuple, list))
                   and any(item.id == pause.id for item in pauses)}
        if entry.id not in writers or writers.intersection(completed):
            return ()
        descendants = tuple(sorted(writers - {entry.id}))
        depth = len(descendants)
        # Exhaust the whole search before accepting uniqueness. Bound both depth
        # and total work, including when a module declares many unrelated tasks.
        if depth > 4 or factorial(depth) * len(names) ** depth > 65536:
            return ()
        # Completed sibling results do not participate in task-local resume
        # counts; avoid scanning their payload rows for every candidate hash.
        resume_writes = tuple(write for write in writes if write[0] in writers and write[1] == "__resume__")
        match = None
        for ordering in permutations(descendants):
            for assignment in product(names, repeat=depth):
                namespace = f"{entry.name}:{entry.id}" + "".join(
                    f"|{name}:{task_id}" for task_id, name in zip(ordering, assignment))
                task_id = ordering[-1] if ordering else entry.id
                if _pause_id(namespace, task_id, resume_writes) == pause.id:
                    if match is not None:
                        return ()
                    match = SimpleNamespace(id=task_id, name=assignment[-1] if assignment else entry.name,
                                            interrupts=(pause,))
        if match is None or pause.id in proven:
            return ()
        proven[pause.id] = match
    return tuple(proven[key] for key in sorted(proven))


async def _interrupt_snapshot(graph, config, previous_head):
    # An immediate replay interrupt can write to the selected historical
    # checkpoint without creating a newer root. Never mistake the old completed
    # branch's head for that suspension. Admission keeps this thread exclusive.
    latest = {"configurable": {key: value for key, value in config["configurable"].items()
                               if key != "checkpoint_id"}}
    snapshot = await graph.aget_state(latest, subgraphs=True)
    head = snapshot.config["configurable"].get("checkpoint_id")
    if "checkpoint_id" in config["configurable"] and head == previous_head:
        snapshot = await graph.aget_state(config, subgraphs=True)
    return snapshot, head


def _save_replay_pause(path, thread_id, snapshot, head):
    checkpoint_id = snapshot.config["configurable"].get("checkpoint_id")
    if checkpoint_id != head:
        # The latest ID is a freshness anchor, not the checkpoint to resume.
        path.write_text(json.dumps([thread_id, checkpoint_id, head]))
    else:
        path.unlink(missing_ok=True)


_STORE_TTL = WeakKeyDictionary()


def _set_store_ttl(agent, ttl):
    _STORE_TTL[agent] = ttl


# Callable configuration stays private: never serialize it into entry metadata.
_STORE_INDEX = WeakKeyDictionary()


def _set_store_index(agent, index):
    if index is None:
        _STORE_INDEX.pop(agent, None)
    else:
        _STORE_INDEX[agent] = index


STORE_VALUE_MAX_BYTES = 16 << 20  # above the 1 MiB read-reply cap: a larger-than-reply item is still refused on read, not on write
STORE_ITEMS_PER_NAMESPACE_MAX = 10_000
STORE_TOTAL_MAX_BYTES = 512 << 20
STORE_CAP_MESSAGE = "store_cap_exceeded"


async def _install_store_caps(store):
    """Hard caps enforced by the database itself, so a node's write and an HTTP write obey the same fixed refusal.

    Value size, items per namespace and total file size; the refusal text is a constant and never
    carries a key, namespace or value.
    """
    async with store.lock:
        for name, event, condition in (
            ("omega_cap_value", "INSERT", "length(NEW.value) > %d" % STORE_VALUE_MAX_BYTES),
            ("omega_cap_value_update", "UPDATE OF value", "length(NEW.value) > %d" % STORE_VALUE_MAX_BYTES),
            ("omega_cap_namespace", "INSERT",
             "(SELECT count(*) FROM store WHERE prefix = NEW.prefix) >= %d AND NOT EXISTS "
             "(SELECT 1 FROM store WHERE prefix = NEW.prefix AND key = NEW.key)" % STORE_ITEMS_PER_NAMESPACE_MAX),
            ("omega_cap_total", "INSERT",
             "(SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) > %d"
             % STORE_TOTAL_MAX_BYTES)):
            await store.conn.execute(
                "CREATE TRIGGER IF NOT EXISTS %s BEFORE %s ON store WHEN %s "
                "BEGIN SELECT RAISE(ABORT, '%s'); END" % (name, event, condition, STORE_CAP_MESSAGE))
        await store.conn.commit()


async def _install_pg_store_caps(store):
    """The Postgres twin of _install_store_caps: one trigger on the deployment's `store` table refuses a value over the cap,
    an item past the per-namespace cap, and any insert once the table passes the total cap, with the same constant text.

    Installed once per schema: concurrent opens serialize on a transaction-scoped advisory lock and the later ones find
    the trigger already there (CREATE OR REPLACE from two sessions at once fails with a concurrent catalog update)."""
    async with store.lock:
        async with store.conn.transaction():
            await store.conn.execute("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(%s, 0))",
                                     ("omega_store_caps:" + persistence.active_deployment(),))
            cursor = await store.conn.execute(
                "SELECT 1 AS present FROM pg_catalog.pg_trigger WHERE tgname = 'omega_cap' "
                "AND tgrelid = pg_catalog.to_regclass('store')")
            if await cursor.fetchone() is not None:
                return
            await store.conn.execute(
                "CREATE OR REPLACE FUNCTION omega_cap_check() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN "
                "IF octet_length(NEW.value::text) > %d THEN RAISE EXCEPTION '%s'; END IF; "
                "IF TG_OP = 'INSERT' THEN "
                "IF (SELECT count(*) FROM store WHERE prefix = NEW.prefix) >= %d AND NOT EXISTS "
                "(SELECT 1 FROM store WHERE prefix = NEW.prefix AND key = NEW.key) THEN RAISE EXCEPTION '%s'; END IF; "
                "IF pg_total_relation_size('store') > %d THEN RAISE EXCEPTION '%s'; END IF; "
                "END IF; RETURN NEW; END $$"
                % (STORE_VALUE_MAX_BYTES, STORE_CAP_MESSAGE, STORE_ITEMS_PER_NAMESPACE_MAX, STORE_CAP_MESSAGE,
                   STORE_TOTAL_MAX_BYTES, STORE_CAP_MESSAGE))
            await store.conn.execute("CREATE TRIGGER omega_cap BEFORE INSERT OR UPDATE OF value ON store "
                                     "FOR EACH ROW EXECUTE FUNCTION omega_cap_check()")


def own_store_notice(entry_id, agent):
    """One line per entry compiled with its own Store: like LangGraph Platform, the deployment store replaces it.

    Names the store's type only, never its contents; the user's store object is never read or written.
    """
    store = getattr(agent, "store", None)
    if store is not None:
        print("graph " + entry_id + ": own store (" + type(store).__name__ + ") replaced; items live in the deployment store",
              file=sys.stderr)


def _store_ttl(agent):
    """The entry's store.ttl settings, or {}: the owned Store always filters expired rows, so a per-item ttl works without store.ttl."""
    ttl = _STORE_TTL.get(agent)
    return {} if ttl is None else ttl


@asynccontextmanager
async def _execution_store(agent, thread_state, *, read_only=False):
    # A store the graph was compiled with is replaced, as LangGraph Platform does (langgraph-api get_graph copies the
    # graph with the deployment store): every entry uses the one project Store, and the user's object is never touched.
    from omega_bridge.store_ttl import TTLStore

    target = persistence.active_target()
    if target is not None:
        # Postgres: the deployment's own schema holds the Store; TTL is the SDK's native one (expired rows are never read).
        async with persistence.open_store(target, persistence.active_deployment(), ttl=_store_ttl(agent),
                                          index=_STORE_INDEX.get(agent),
                                          read_only=read_only) as store:
            # One project Store, as under SQLite: every entry of the deployment reads and writes the same rows, all under
            # the project scope. A caller that names no entry is still refused, never handed the whole table.
            from omega_bridge.store_scope import EntryScopedStore

            if not read_only:
                await _install_pg_store_caps(store)
            entry = thread_state.get("storeEntry", thread_state.get("entryId"))
            yield EntryScopedStore(store, "project" if isinstance(entry, str) and entry else None)
        return
    directory = Path(thread_state["dataDir"])
    if not directory.is_absolute() or not directory.is_dir() or directory.is_symlink():
        raise ValueError("Invalid adapter store directory")
    parts = state_parts(thread_state) if "entryId" in thread_state else ()
    if parts and directory.parts[-len(parts):] == parts:
        # registry: <data root>/adapters/<entry hash>/{threads,runs}/<scope hash>. One Store per
        # project, shared by every entry (an Agent Server deployment has one store).
        root = directory.parents[len(parts) - 1]
        directory = root / "store"
        if directory.is_symlink() or not directory.resolve().is_relative_to(root.resolve()):
            raise ValueError("Invalid adapter store directory")
        if not read_only:
            directory.mkdir(mode=0o700, exist_ok=True)
    # Direct callers retain their existing store inside the caller-owned dataDir.
    if not directory.is_absolute() or not directory.is_dir() or directory.is_symlink():
        raise ValueError("Invalid adapter store directory")
    database = directory / "store.sqlite3"
    if database.is_symlink():
        raise ValueError("Invalid adapter store file")
    if read_only:
        import aiosqlite

        # Inspection must neither create a database nor run SDK migrations. A
        # lock fails promptly instead of waiting in SQLite's uncancellable busy handler.
        async with aiosqlite.connect(database.as_uri() + "?mode=ro", uri=True,
                                     timeout=0, isolation_level=None) as connection:
            # Live-row reads only: no setup, migration, sweep or TTL refresh here.
            yield TTLStore(connection, ttl=_store_ttl(agent))
    else:
        ttl = _store_ttl(agent)
        # One owned store carries both settings: index search uses the same live-row filter. It is always the
        # TTL-aware Store: a row put with a ttl is invisible once expired, with or without a store.ttl block.
        index = _STORE_INDEX.get(agent)
        async with TTLStore.from_conn_string(str(database), ttl=ttl,
                                             **({"index": index} if index is not None else {})) as store:
            try:
                await store.setup()
                await _install_store_caps(store)
                await _sweep(store)
                yield store
            finally:
                # The SDK context closes SQLite but leaves its batching task alive.
                store._task.cancel()
                await asyncio.gather(store._task, return_exceptions=True)


async def _sweep(store):
    """Delete expired rows, bounded per open (store_ttl _SWEEP: 1000 rows) and idempotent. Reads filter expired rows
    either way, so a failed sweep is logged (its error class only, never a key, namespace or value) and the store opens."""
    import sqlite3
    try:
        await store.sweep_expired()
    except sqlite3.Error as error:
        print("store sweep failed (" + type(error).__name__ + "); expired items stay hidden and are swept later", file=sys.stderr)


@asynccontextmanager
async def _read_store(agent, state, deadline, rows):
    """Stream `rows(store, cursor)` on an owned read-only Store connection and ONE read snapshot.

    Never setup()/migrate: a missing or incomplete SDK schema is an unused Store and
    yields nothing. SQLite work is interrupted at the deadline, and the transaction
    is rolled back and the connection closed before the caller replies.
    """
    import sqlite3

    async with _execution_store(agent, state, read_only=True) as store:
        # Do not use store._cursor(): it implicitly calls setup()/migrations.
        async with store.conn.cursor() as cursor:
            # asyncio cancellation alone cannot stop aiosqlite's worker thread.
            # Interrupt expensive preflight/filter/sort work inside SQLite too.
            await store.conn.set_progress_handler(lambda: int(monotonic() >= deadline), 1000)

            async def items():
                if monotonic() >= deadline:
                    raise TimeoutError("Store read deadline exceeded")
                await cursor.execute("PRAGMA query_only = ON")
                await cursor.execute("BEGIN")
                # Establish the same read snapshot for schema, preflight and page.
                # Missing/incomplete SDK schema is an unused Store, never a reason
                # for this read-only route to initialize or upgrade it.
                await cursor.execute("SELECT count(*) FROM sqlite_master WHERE type = 'table' "
                                     "AND name IN ('store', 'store_migrations')")
                if (await cursor.fetchone())[0] != 2:
                    return
                await cursor.execute("SELECT v FROM store_migrations ORDER BY v DESC LIMIT 1")
                version = await cursor.fetchone()
                if version is None or version[0] != len(store.MIGRATIONS) - 1:
                    return
                async for row in rows(store, cursor):
                    yield row

            stream = items()
            try:
                # BEGIN covers both preflight and the read. Stop on response
                # overflow without fetching/decoding the remaining rows.
                yield stream
            except (asyncio.CancelledError, TimeoutError):
                await store.conn.interrupt()
                raise
            except Exception as error:
                if (monotonic() >= deadline or (isinstance(error, sqlite3.OperationalError)
                        and error.sqlite_errorcode in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED))):
                    raise TimeoutError("Store read deadline exceeded") from None
                raise
            finally:
                await stream.aclose()
                # Clear before ending the read transaction; settle before reply.
                await store.conn.set_progress_handler(None, 0)
                if store.conn.in_transaction:
                    await store.conn.rollback()


# Only scalar lengths cross into Python until a row's raw 1 MiB bound is proven: TEXT
# values are refused, and native BLOB length(value) uses SQLite metadata (a CAST would read it).
_OVERSIZED_ROW = ("CASE WHEN typeof(value) != 'blob' THEN 1 ELSE length(CAST(prefix AS BLOB)) + "
                  "length(CAST(key AS BLOB)) + length(value) > ? END")


def _live_rows(agent):
    """The 41b live-row filter for size preflights: the owned Store always hides expired rows."""
    from omega_bridge.store_ttl import _LIVE

    return " AND " + _LIVE


def _pg_ns(store, namespace):
    """The namespace as stored: under the entry's scope label when the store is entry-scoped."""
    label = getattr(store, "scope_label", None)
    return (label, *namespace) if label is not None else tuple(namespace)


def _pg_namespace_condition(namespace_prefix):
    """SQL (Postgres Store layout: prefix holds the dotted namespace) for rows at or under a namespace prefix.
    `namespace_prefix` is the stored form (see _pg_ns)."""
    if not namespace_prefix:
        return "TRUE", ()
    text = ".".join(namespace_prefix)
    escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return "(prefix = %s OR prefix LIKE %s)", (text, escaped + ".%")


_PG_LIVE = "(expires_at IS NULL OR expires_at > now())"


def _pg_live(store):
    """The live-row filter only for a store.ttl entry (the SDK's omit_expired); an entry without TTL ignores expires_at."""
    return _PG_LIVE if getattr(store, "ttl_config", None) and store.ttl_config.get("omit_expired") else "TRUE"
_PG_OVERSIZED = "octet_length(prefix) + octet_length(key) + octet_length(value::text) > %s"


async def _pg_oversized(store, where, params):
    """Whether a live row the read could return is over 1 MiB, found by scalar lengths before any value is fetched."""
    async with store.lock:
        cursor = await store.conn.execute(f"SELECT 1 FROM store WHERE {where} AND {_pg_live(store)} AND {_PG_OVERSIZED} LIMIT 1",
                                          (*params, 1048576))
        found = await cursor.fetchone()
        await cursor.close()
    return found is not None


async def _pg_store_migrated(store):
    """Catalog-only check (never blocked by a table lock): the deployment's `store` table exists with its TTL column."""
    async with store.lock:
        cursor = await store.conn.execute(
            "SELECT 1 AS present FROM information_schema.columns WHERE table_schema = current_schema() "
            "AND table_name = 'store' AND column_name = 'expires_at'")
        found = await cursor.fetchone()
        await cursor.close()
    return found is not None


@asynccontextmanager
async def _pg_read(agent, state, deadline, produce):
    """A Postgres Store read: the deployment's Store, no setup beyond the SDK's own, bounded by the deadline."""
    async with _execution_store(agent, state, read_only=True) as store:
        async def items():
            if monotonic() >= deadline:
                raise TimeoutError("Store read deadline exceeded")
            try:
                async with asyncio.timeout(max(0.0, deadline - monotonic())):
                    # Inspection never creates or migrates: a Store this deployment never set up, or one still at
                    # migration 0 (no expires_at), holds nothing the read may return.
                    if not await _pg_store_migrated(store):
                        return
                    async for row in produce(store):
                        yield row
            except TimeoutError:
                raise TimeoutError("Store read deadline exceeded") from None

        stream = items()
        try:
            yield stream
        finally:
            await stream.aclose()


def search_store(agent, state, *, namespace_prefix, filter, limit, offset, deadline):
    """Stream one native search on an owned Store connection/read snapshot.

    SQLite Store 3.1.3's asearch/abatch owns its transaction and fetches the whole
    page eagerly. Reuse its query builder and decoder on one incremental cursor
    instead. A filter-free size preflight covers the WHOLE namespace prefix:
    native JSON predicates may parse huge values later excluded by filter/offset.
    Only scalar lengths cross into Python until that raw 1 MiB bound is proven;
    the route checks escaping and cumulative wire size before fetching more.
    """
    if persistence.active_target() is not None:
        async def pg_rows(store):
            condition, params = _pg_namespace_condition(_pg_ns(store, tuple(namespace_prefix)))
            if await _pg_oversized(store, condition, params):
                yield None  # Too large, before any native value fetch/decode.
                return
            # One native query on a server-side cursor, consumed one row at a time (the native asearch fetches and
            # decodes the whole page): an over-cap reply never materialises the rest of the page in Python.
            from langgraph.store.base import SearchOp
            from langgraph.store.postgres.base import _decode_ns_bytes, _row_to_search_item

            scope = _pg_ns(store, ())
            op = SearchOp(namespace_prefix=_pg_ns(store, tuple(namespace_prefix)), filter=native_filter(store, filter),
                          limit=limit, offset=offset, query=None, refresh_ttl=False)
            queries, embeddings = store._prepare_batch_search_queries([(0, op)])
            if embeddings or len(queries) != 1:
                raise ValueError("Unexpected native Store search plan")
            query, params = queries[0]
            async with store.lock, store.conn.transaction():
                async with store.conn.cursor(name="omega_store_search") as cursor:
                    await cursor.execute(query, params)
                    for _ in range(limit):
                        if monotonic() >= deadline:
                            raise TimeoutError("Store search deadline exceeded")
                        row = await cursor.fetchone()
                        if row is None:
                            break
                        item = _row_to_search_item(_decode_ns_bytes(row["prefix"]), row, loader=store._deserializer)
                        yield {"namespace": list(item.namespace)[len(scope):], "key": item.key, "value": item.value}

        return _pg_read(agent, state, deadline, pg_rows)
    from langgraph.store.base import SearchOp
    from langgraph.store.sqlite.base import (_decode_ns_text, _namespace_prefix_condition,
                                            _row_to_search_item)

    async def rows(store, cursor):
        condition, params = _namespace_prefix_condition(tuple(namespace_prefix))
        # No filter, ORDER BY, or raw value projection. TEXT key/label lengths
        # still require SQLite to read those fields (documented in the README).
        # Under store.ttl an expired row is absent (as in the search itself), so it cannot force a refusal.
        await cursor.execute("SELECT 1 FROM store WHERE " + condition + _live_rows(agent) + " AND " + _OVERSIZED_ROW
                             + " LIMIT 1", (*params, 1048576))
        if await cursor.fetchone() is not None:
            yield None  # Too large, before any native value fetch/decode.
            return
        op = SearchOp(namespace_prefix=tuple(namespace_prefix), filter=native_filter(store, filter),
                      limit=limit, offset=offset, query=None, refresh_ttl=False)
        queries, embeddings = store._prepare_batch_search_queries([(0, op)])
        if embeddings or len(queries) != 1 or queries[0][2]:
            raise ValueError("Unexpected native Store search plan")
        query, params, _ = queries[0]
        await cursor.execute(query, params)  # One filter/sort, requested LIMIT/OFFSET.
        for _ in range(limit):
            if monotonic() >= deadline:
                raise TimeoutError("Store search deadline exceeded")
            row = await cursor.fetchone()
            if row is None:
                break
            item = _row_to_search_item(_decode_ns_text(row[0]), {
                "key": row[1], "value": row[2], "created_at": row[3],
                "updated_at": row[4], "expires_at": row[5],
                "ttl_minutes": row[6], "score": row[7],
            }, loader=store._deserializer)
            yield {"namespace": list(item.namespace), "key": item.key, "value": item.value}

    return _read_store(agent, state, deadline, rows)


def list_store_namespaces(agent, state, *, prefix, suffix, max_depth, limit, offset, deadline):
    """Stream the native list_namespaces page (one SELECT) on the read-only snapshot; None means an oversized label."""
    if persistence.active_target() is not None:
        async def pg_rows(store):
            async with store.lock:
                scope, scope_params = _pg_namespace_condition(_pg_ns(store, ()))
                cursor = await store.conn.execute(
                    f"SELECT 1 FROM store WHERE {scope} AND octet_length(prefix) > %s AND {_pg_live(store)} LIMIT 1",
                    (*scope_params, 1048576))
                found = await cursor.fetchone()
                await cursor.close()
            if found is not None:
                yield None
                return
            for namespace in await store.alist_namespaces(prefix=tuple(prefix) if prefix else None,
                                                          suffix=tuple(suffix) if suffix else None,
                                                          max_depth=max_depth, limit=limit, offset=offset):
                yield list(namespace)

        return _pg_read(agent, state, deadline, pg_rows)
    from langgraph.store.base import ListNamespacesOp, MatchCondition
    from langgraph.store.sqlite.base import NS_MATCH_FUNCTION, _decode_ns_text, _namespace_match

    conditions = tuple(MatchCondition(match_type=kind, path=tuple(path))
                       for kind, path in (("prefix", prefix), ("suffix", suffix)) if path)
    op = ListNamespacesOp(match_conditions=conditions, max_depth=max_depth, limit=limit, offset=offset)

    async def rows(store, cursor):
        # Before any row (or the SDK's Python matcher) sees a namespace, bound every stored label
        # in this entry: a conservative, scalar-only check, like search's preflight.
        # Under store.ttl an expired row is absent (as in the listing itself), so it cannot force a refusal.
        await cursor.execute("SELECT 1 FROM store WHERE length(CAST(prefix AS BLOB)) > ?" + _live_rows(agent)
                             + " LIMIT 1", (1048576,))
        if await cursor.fetchone() is not None:
            yield None
            return
        # setup() registers the SDK's segment matcher; a read-only connection needs it too.
        await store.conn.create_function(NS_MATCH_FUNCTION, 2, _namespace_match, deterministic=True)
        (query, params), = store._get_batch_list_namespaces_queries([(0, op)])
        await cursor.execute(query, params)
        for _ in range(limit):
            if monotonic() >= deadline:
                raise TimeoutError("Store read deadline exceeded")
            row = await cursor.fetchone()
            if row is None:
                break
            yield list(_decode_ns_text(row[0]))

    return _read_store(agent, state, deadline, rows)


def get_store_item(agent, state, *, namespace, key, deadline):
    """Stream the native get (no TTL refresh) as zero or one item; None means oversized."""
    if persistence.active_target() is not None:
        async def pg_rows(store):
            if await _pg_oversized(store, "prefix = %s AND key = %s", (".".join(_pg_ns(store, namespace)), key)):
                yield None
                return
            item = await store.aget(tuple(namespace), key, refresh_ttl=False)
            if item is not None:
                yield {"namespace": list(item.namespace), "key": item.key, "value": item.value}

        return _pg_read(agent, state, deadline, pg_rows)
    from langgraph.store.base import GetOp
    from langgraph.store.sqlite.base import _namespace_to_text, _row_to_item

    async def rows(store, cursor):
        # The same raw size preflight as search, for this one row, before its value is fetched.
        # Under store.ttl, the same expiry filter as the TTL-aware GET: an expired row is absent (404), not 413.
        await cursor.execute("SELECT 1 FROM store WHERE prefix = ? AND key = ?" + _live_rows(agent)
                             + " AND " + _OVERSIZED_ROW, (_namespace_to_text(tuple(namespace)), key, 1048576))
        if await cursor.fetchone() is not None:
            yield None
            return
        queries = store._get_batch_GET_ops_queries([(0, GetOp(tuple(namespace), key, refresh_ttl=False))])
        if [query.kind for query in queries] != ["get"]:
            raise ValueError("Unexpected native Store get plan")
        await cursor.execute(queries[0].query, queries[0].params)
        row = await cursor.fetchone()
        if row is not None:
            item = _row_to_item(tuple(namespace), {"key": row[0], "value": row[1], "created_at": row[2],
                                                   "updated_at": row[3]}, loader=store._deserializer)
            yield {"namespace": list(item.namespace), "key": item.key, "value": item.value}

    return _read_store(agent, state, deadline, rows)


class StoreOpRefused(ValueError):
    """A store operation the entry's Store cannot honour as asked; the code names why, never a value."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def _store_stamp(value):
    """A native Item timestamp as UTC ISO-8601 with milliseconds and Z, like the serve store's stamps."""
    from datetime import timezone
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


async def store_op(agent, state, op, args):
    """One HTTP-store operation on the entry's OWN Store: the very store a run is given.

    Writes and reads go through the native SDK API on a store opened exactly as for a run
    (_execution_store), so store.ttl, store.index (the entry's own embedder) and the TTL live-row
    filter apply to HTTP callers and to the graph alike. Item views add the row's expiry in epoch ms.
    """
    import sqlite3
    try:
        return await _store_op(agent, state, op, args)
    except (sqlite3.Error, *_postgres_errors()) as error:
        if STORE_CAP_MESSAGE in str(error):  # Fixed refusal: no key, namespace or value is ever named.
            raise StoreOpRefused(STORE_CAP_MESSAGE) from None
        raise
    except TypeError as error:
        # orjson refuses integers beyond 64 bits and nesting deeper than 254 levels.
        raise StoreOpRefused("store_value_unsupported") from error
    except ValueError as error:
        from langgraph.store.base import InvalidNamespaceError
        if isinstance(error, InvalidNamespaceError):  # For example the reserved "langgraph" root label.
            raise StoreOpRefused("store_value_unsupported") from error
        raise


def store_search_mode(agent, query):
    """"semantic" when a query meets the entry's store.index; the native Store otherwise ignores the query."""
    return "semantic" if query and _STORE_INDEX.get(agent) is not None else "list"


async def _refuse_oversized_rows(agent, store, where, params):
    """Refuse before any decode when a row the read could return is over 1 MiB (the graph can write larger values)."""
    async with store.lock:
        cursor = await store.conn.execute("SELECT 1 FROM store WHERE " + where + _live_rows(agent) + " AND " + _OVERSIZED_ROW
                                          + " LIMIT 1", (*params, 1048576))
        found = await cursor.fetchone()
        await cursor.close()
    if found is not None:
        raise StoreOpRefused("store_op_too_large")


async def _store_op(agent, state, op, args):
    postgres = persistence.active_target() is not None
    if not postgres:
        from langgraph.store.sqlite.base import _namespace_prefix_condition, _namespace_to_text
    async with _execution_store(agent, state) as store:
        if op in ("get", "search"):
            if postgres:
                where, params = (("prefix = %s AND key = %s", (".".join(_pg_ns(store, args["namespace"])), args["key"])) if op == "get"
                                 else _pg_namespace_condition(_pg_ns(store, tuple(args["namespacePrefix"]))))
                if await _pg_oversized(store, where, params):
                    raise StoreOpRefused("store_op_too_large")
            elif op == "get":
                await _refuse_oversized_rows(agent, store, "prefix = ? AND key = ?", (_namespace_to_text(tuple(args["namespace"])), args["key"]))
            else:
                condition, params = _namespace_prefix_condition(tuple(args["namespacePrefix"]))
                await _refuse_oversized_rows(agent, store, condition, params)
        async def view(item, score=False):
            async with store.lock:
                if postgres:
                    cursor = await store.conn.execute(
                        "SELECT floor(extract(epoch FROM expires_at) * 1000)::bigint AS expires_ms FROM store "
                        "WHERE prefix = %s AND key = %s", (".".join(_pg_ns(store, item.namespace)), item.key))
                    found = await cursor.fetchone()
                    row = None if found is None else (found["expires_ms"],)
                else:
                    cursor = await store.conn.execute(
                        "SELECT CAST(round((julianday(expires_at) - 2440587.5) * 86400000) AS INTEGER) "
                        "FROM store WHERE prefix = ? AND key = ?", (_namespace_to_text(tuple(item.namespace)), item.key))
                    row = await cursor.fetchone()
                await cursor.close()
            result = {"namespace": list(item.namespace), "key": item.key, "value": item.value,
                      "created_at": _store_stamp(item.created_at), "updated_at": _store_stamp(item.updated_at),
                      "expires_at": None if row is None else row[0]}
            if score:
                result["score"] = getattr(item, "score", None)
            return result

        if op == "put":
            options = {}
            if "index" in args:
                options["index"] = args["index"]
            if "ttl" in args:
                options["ttl"] = args["ttl"]
            await store.aput(tuple(args["namespace"]), args["key"], args["value"], **options)
            item = await store.aget(tuple(args["namespace"]), args["key"], refresh_ttl=False)
            if item is None:
                raise ValueError("Store put was not readable")
            return {"item": await view(item)}
        if op == "get":
            item = await store.aget(tuple(args["namespace"]), args["key"], refresh_ttl=args.get("refreshTtl", False))
            return {"item": None if item is None else await view(item)}
        if op == "delete":
            # Only a live item counts as deleted, as for a read.
            found = await store.aget(tuple(args["namespace"]), args["key"], refresh_ttl=False) is not None
            if found:
                await store.adelete(tuple(args["namespace"]), args["key"])
            return {"deleted": found}
        if op == "search":
            query = args.get("query") or None
            mode = store_search_mode(agent, query)
            limit, offset = args["limit"], args["offset"]
            if mode == "semantic":
                # The native vector query scores only limit*2 candidates before OFFSET: page from the top instead.
                limit, offset = offset + limit, 0
            items = await store.asearch(tuple(args["namespacePrefix"]), query=query, filter=native_filter(store, args.get("filter")) or None,
                                        limit=limit, offset=offset, refresh_ttl=args.get("refreshTtl", False))
            if mode == "semantic":
                items = items[args["offset"]:]
            return {"mode": mode, "items": [await view(item, True) for item in items]}
        if op == "namespaces":
            found = await store.alist_namespaces(prefix=tuple(args["prefix"]) if args.get("prefix") else None,
                                                 suffix=tuple(args["suffix"]) if args.get("suffix") else None,
                                                 max_depth=args.get("maxDepth"), limit=args["limit"], offset=args["offset"])
            return {"namespaces": [list(namespace) for namespace in found]}
    raise ValueError("Unknown store operation")


@asynccontextmanager
async def _execution_cache(agent, thread_state):
    # Preserve an application backend; graphs with no policies stay uncached.
    # Child graphs own their backends: the SDK does not inherit a parent's cache.
    if agent.cache is not None or (agent.cache_policy is None and not any(
            node.cache_policy is not None for node in agent.nodes.values())):
        yield {}
        return
    from langgraph.cache.sqlite import SqliteCache

    directory = Path(thread_state["dataDir"])
    if not directory.is_absolute() or not directory.is_dir() or directory.is_symlink():
        raise ValueError("Invalid adapter cache directory")
    parts = state_parts(thread_state) if "entryId" in thread_state else ()
    if parts and directory.parts[-len(parts):] == parts:
        directory = directory.parent.parent  # Shared by this entry's threads and runs.
    if not directory.is_dir() or directory.is_symlink():
        raise ValueError("Invalid adapter cache directory")
    database = directory / "cache.sqlite3"
    if any(path.is_symlink() for path in (database, database.with_name(database.name + "-wal"),
                                          database.with_name(database.name + "-shm"))):
        raise ValueError("Invalid adapter cache file")
    cache = SqliteCache(path=str(database))
    try:
        yield {"cache": cache}
    finally:
        # Pinned SDK 3.1.3 has no public close; serialize with its worker operations.
        with cache._lock:
            cache._conn.close()


def _native_json(value):
    """A native stream value as JSON (pydantic models and dataclasses such as Interrupt as their fields), or None."""
    import dataclasses
    from pydantic import BaseModel

    def fields(item):
        if isinstance(item, BaseModel):
            return item.model_dump(mode="json")
        if dataclasses.is_dataclass(item) and not isinstance(item, type):
            return {field.name: getattr(item, field.name) for field in dataclasses.fields(item)}
        raise TypeError("Not JSON-compatible")
    try:
        return json.loads(json.dumps(value, default=fields, allow_nan=False))
    except (TypeError, ValueError, RecursionError):
        return None


# A messages part's metadata keeps LangGraph's own position keys and the run, thread and checkpoint ids only: LangGraph
# copies config metadata and configurable values into it, and those are not the host's to store.
_NATIVE_METADATA_KEYS = ("langgraph_node", "langgraph_step", "langgraph_path", "langgraph_triggers", "langgraph_checkpoint_ns",
                         "checkpoint_ns", "tags", "run_id", "thread_id", "checkpoint_id")
# Response metadata that names the call. `logprobs` is handled apart: values and positions go to the host, token text
# too (the host replaces it with the redacted text lane's slice), `bytes` never.
_NATIVE_RESPONSE_METADATA_KEYS = ("model_name", "model_provider", "finish_reason", "stop_reason", "system_fingerprint", "id")
# The tool-call fields of a message, as LangGraph streams them. The host (events.ts storedPiece) is the gate that tiers,
# redacts and caps each one (fi-security ruling on bridge-messages-tool-calls); the child sends them faithfully.
_NATIVE_MESSAGE_KEYS = ("type", "id", "name", "usage_metadata", "chunk_position", "tool_calls", "invalid_tool_calls",
                        "additional_kwargs", "tool_call_id", "status", "artifact")


def _native_logprobs(logprobs):
    """Token logprobs without `bytes` (they would rebuild the raw text): token, logprob and top_logprobs only."""
    if not isinstance(logprobs, dict) or not isinstance(logprobs.get("content"), list):
        return None
    def entry(item):
        return {key: item[key] for key in ("token", "logprob") if key in item}
    return {"content": [{**entry(item), "top_logprobs": [entry(top) for top in item.get("top_logprobs") or [] if isinstance(top, dict)]}
                        for item in logprobs["content"] if isinstance(item, dict)]}


def _native_frame(mode, namespace, value):
    """One part of LangGraph's own stream (values, updates, messages, custom), as the SDK emitted it.

    Only on the content lane: graph state, node writes, model chunks and their metadata are content. A model
    chunk's text travels apart from the chunk (``text``) so the host's streamed-text redaction still covers it. The
    chunk also carries the tool-call content native LangGraph streams (tool-call arguments, tool_calls,
    additional_kwargs, non-text content blocks, a ToolMessage's tool_call_id, status and artifact, logprobs without
    ``bytes``); the host tiers, redacts and caps each field before it stores or serves it.
    """
    frame = {"kind": "native", "mode": mode, "ns": list(namespace)}
    if mode == "messages":
        message, metadata = value
        dumped = _native_json(message)
        dumped = dumped if isinstance(dumped, dict) else {}
        # Model-written fields travel raw to the host, which redacts them across pieces (lane-redaction.ts) before
        # anything is stored or served; plain text content stays in `text`, a list content keeps its blocks.
        chunk = {key: dumped[key] for key in _NATIVE_MESSAGE_KEYS if key in dumped}
        if isinstance(dumped.get("content"), list):
            chunk["content"] = dumped["content"]
        if isinstance(dumped.get("response_metadata"), dict):
            chunk["response_metadata"] = {key: dumped["response_metadata"][key] for key in _NATIVE_RESPONSE_METADATA_KEYS
                                          if key in dumped["response_metadata"]}
            logprobs = _native_logprobs(dumped["response_metadata"].get("logprobs"))
            if logprobs is not None:
                chunk["response_metadata"]["logprobs"] = logprobs
        chunk["tool_call_chunks"] = [{key: call[key] for key in ("type", "id", "name", "index", "args") if key in call}
                                     for call in dumped.get("tool_call_chunks") or [] if isinstance(call, dict)]
        kept = {}
        for key in _NATIVE_METADATA_KEYS:
            if key not in (metadata or {}):
                continue
            item = metadata[key]
            converted = _native_json(item)
            if converted is not None or item is None:
                kept[key] = converted
        frame["text"] = _text(message)
        frame["data"] = [chunk, kept]
    else:
        frame["data"] = _native_json(value)
    return frame


_DEBUG_CONFIGURABLE_KEEP = ("thread_id", "checkpoint_ns", "checkpoint_id", "checkpoint_map")


def _mask_debug_config(config):
    # Exactly {"configurable": {kept keys}}: every other key (metadata, tags, run_name, callbacks, ...) is dropped.
    if not isinstance(config, dict):
        return config
    configurable = config.get("configurable")
    return {"configurable": {key: item for key, item in configurable.items() if key in _DEBUG_CONFIGURABLE_KEEP}} \
        if isinstance(configurable, dict) else {}


def _masked_checkpoint_payload(payload):
    """A checkpoint payload (a `debug` checkpoint part's payload, or a `checkpoints` stream chunk) with the caller's values removed."""
    payload = dict(payload)
    for key in ("config", "parent_config"):
        if key in payload:
            payload[key] = _mask_debug_config(payload[key])
    # One policy for every surface: the same closed allowlist a ThreadState row uses (metadata_policy).
    from omega_bridge.metadata_policy import allowed_metadata
    payload["metadata"] = allowed_metadata(payload.get("metadata"))
    if isinstance(payload.get("tasks"), list):
        payload["tasks"] = [{**task, "state": _mask_debug_config(task["state"])} if isinstance(task, dict) and "state" in task else task
                            for task in payload["tasks"]]
    return payload


def _masked_debug_part(value):
    """One SDK `debug` part with the caller's values removed (`{type, step, timestamp, payload}`), or None if malformed.

    The docs promise that a caller's `configurable` values and config metadata are never stored (the metadata
    bullet in docs/public-docs/deploy/frameworks/langgraph.md). The SDK echoes both: checkpoint
    `config`/`parent_config`/task `state` carry any caller `configurable` key, a task's `metadata` is the caller's
    config metadata, and a checkpoint's `metadata` merges it with the SDK's own. So `configurable` keeps only the
    SDK-set identity keys (the masker), a checkpoint's `metadata` goes through metadata_policy.allowed_metadata (`source`, `step`, `parents`, typed), and a
    task's `metadata` is emptied. Anything that is not a well-formed debug part yields None (no frame).
    """
    if not isinstance(value, dict) or set(value) != {"type", "step", "timestamp", "payload"}:
        return None
    kind, payload = value["type"], _native_json(value["payload"])
    if kind not in ("checkpoint", "task", "task_result") or not isinstance(payload, dict):
        return None

    if kind == "checkpoint":
        payload = _masked_checkpoint_payload(payload)
    elif kind == "task":
        payload["metadata"] = {}
    return {"type": kind, "step": _native_json(value["step"]), "timestamp": _native_json(value["timestamp"]),
            "payload": payload}


def _debug_native_frame(namespace, value, content_lane=True):
    """One part of LangGraph's own `debug` stream as a native frame (masked), or None for a malformed part.

    On the metadata-only lane the masked part is reduced further to its content-free shape (`_shape_debug_part`).
    """
    part = _masked_debug_part(value)
    if part is not None and not content_lane:
        part = _shape_debug_part(part)
    return None if part is None else {"kind": "native", "mode": "debug", "ns": list(namespace), "data": part}


TASK_NAME_MAX = 128
TASK_NAMESPACE_DEPTH = 8


def _drawn_group_ids(agent, functional):
    """The ids of the groups the entry's described topology draws (the same `_with_groups` the describe uses)."""
    if functional:
        return frozenset()
    try:
        topology = _with_groups(agent, _topology(agent))
    except Exception:
        return frozenset()
    found = set()

    def walk(groups):
        for group in groups:
            found.add(group["id"])
            walk(group.get("groups", ()))
    walk((topology or {}).get("groups", ()))
    return frozenset(found)


def _printable_task_text(value, limit=TASK_NAME_MAX):
    return isinstance(value, str) and 0 < len(value) <= limit and value.isprintable()


class _TaskStatus:
    """Turn the SDK's `tasks` (and `updates`) parts into bounded `task` frames (omega-bridge task-status-v1).

    Only structure leaves the process: names, ids, a per-namespace tick and a status. A task's `input` and `result`
    never do, and its error text only on the content lane. A namespace is kept only when it is the root or every
    segment is `name:taskid` of a DRAWN group (the entry's described topology), at most 8 deep.
    """

    def __init__(self, drawn, content_lane):
        self.drawn = drawn
        self.content_lane = content_lane
        self.ticks = {}      # namespace -> {"step", "dirty", "pushes"}
        self.started = {}    # (namespace, task id) -> {"name", "step", "done"}
        self.wrote = {}      # (namespace, step, name) -> count of `updates` parts not yet consumed
        self.credits = {}    # (namespace, step, name) -> cached `updates` parts not yet matched to a task

    def _kept(self, namespace):
        if not namespace:
            return True
        if len(namespace) > TASK_NAMESPACE_DEPTH:
            return False
        names = []
        for part in namespace:
            name, colon, task = part.partition(":")
            if not colon or not name or not task or "|" in part or not _printable_task_text(part, 256):
                return False
            names.append(name)
        return ":".join(names) in self.drawn

    def update(self, namespace, value):
        """Count one `updates` part per node it names, so the node's result can say it wrote.

        On a resume the SDK re-applies a finished task's saved writes as an `updates` part marked cached, with no
        result of its own, and without saying which task. Each such part is a credit for its node name; once as many
        started tasks of that name and tick are still open as there are credits, those are the cached ones and are
        closed (cached, so the tick is not advanced).
        """
        namespace = tuple(namespace)
        if not isinstance(value, dict) or not self._kept(namespace):
            return []
        tick = self.ticks.get(namespace)
        step = tick["step"] if tick is not None else 0
        cached = isinstance(value.get("__metadata__"), dict) and value["__metadata__"].get("cached") is True
        frames = []
        for node in value:
            if node in ("__metadata__", "__interrupt__"):
                continue
            key = (namespace, step, node)
            if cached:
                self.credits[key] = self.credits.get(key, 0) + 1
                frames.extend(self._flush(namespace, step, node))
            else:
                self.wrote[key] = self.wrote.get(key, 0) + 1
        return frames

    def _flush(self, namespace, step, name):
        key = (namespace, step, name)
        credits = self.credits.get(key, 0)
        if credits <= 0:
            return []
        open_tasks = [task_id for (ns, task_id), info in self.started.items()
                      if ns == namespace and info["name"] == name and info["step"] == step and not info["done"]]
        if len(open_tasks) > credits:
            return []  # Some of them still run: a later result or cached part settles which.
        frames = []
        for task_id in open_tasks:
            self.started[(namespace, task_id)]["done"] = True
            frames.append({"kind": "task", "ns": list(namespace), "phase": "result", "id": task_id, "name": name,
                           "step": step, "status": "succeeded", "wrote": True, "cached": True})
        self.credits[key] = 0
        if frames and all(info["done"] for (ns, _), info in self.started.items() if ns == namespace and info["step"] == step):
            self.ticks[namespace]["dirty"] = True  # Every task of the tick is settled (all from saved writes): the tick ends.
        return frames

    def task(self, namespace, payload):
        namespace = tuple(namespace)
        if not isinstance(payload, dict) or not self._kept(namespace):
            return []
        task_id, name = payload.get("id"), payload.get("name")
        if not _printable_task_text(task_id) or not _printable_task_text(name) or ":" in name or "|" in name:
            return []
        tick = self.ticks.setdefault(namespace, {"step": 0, "dirty": False, "pushes": 0, "plain": set(), "sent": set()})
        if "result" not in payload and "interrupts" not in payload:
            if tick["dirty"]:
                tick["step"] += 1
                tick["dirty"], tick["pushes"], tick["plain"], tick["sent"] = False, 0, set(), set()
            # The Send (PUSH) index of the task in its tick: LangGraph emits a tick's starts in task order, so the
            # count of pushes before it is the same on a run, a resume and a replay. A plain node call is 0.
            # A plain call of a node is 0, and a Send's index counts the tick's Sends. When one node runs both ways in a
            # tick, `name[k]` must still name one task: the plain call takes the index after every Send (the SDK starts a
            # tick's Sends before its plain calls), and a Send that starts after a plain call of its node is one higher.
            index = 0
            if "__pregel_push" in (payload.get("triggers") or ()):
                index = tick["pushes"] + (1 if name in tick["plain"] else 0)
                tick["pushes"] += 1
                tick["sent"].add(name)
            else:
                tick["plain"].add(name)
                if name in tick["sent"]:
                    index = tick["pushes"]
            self.started[(namespace, task_id)] = {"name": name, "step": tick["step"], "done": False}
            return [{"kind": "task", "ns": list(namespace), "phase": "start", "id": task_id, "name": name,
                     "step": tick["step"], "index": index}]
        info = self.started.get((namespace, task_id))
        if info is not None and info["done"]:
            return []  # Already closed by its cached writes.
        cached = info is None
        step = tick["step"] if info is None else info["step"]
        if info is not None:
            info["done"] = True
            tick["dirty"] = True
        key = (namespace, step, name)
        wrote = self.wrote.get(key, 0) > 0
        if wrote:
            self.wrote[key] -= 1
        error = payload.get("error")
        if payload.get("interrupts"):
            status = "waiting"
        elif error is not None:
            status = "cancelled" if isinstance(error, asyncio.CancelledError) or type(error).__name__ in ("CancelledError", "NodeCancelledError") else "failed"
        else:
            status = "succeeded"
        frame = {"kind": "task", "ns": list(namespace), "phase": "result", "id": task_id, "name": name, "step": step,
                 "status": status, "wrote": wrote}
        if cached:
            frame["cached"] = True
        if status == "failed" and self.content_lane:
            text = " ".join(str(error).split())
            text = "".join(char for char in text if char.isprintable())[:240]
            if text:
                frame["error"] = text
        return [frame, *self._flush(namespace, step, name)]


# ---- Native stream payloads on the metadata-only lane (owner default-on K4, fi-security safe form) ----
# ONE positive allowlist: a frame carries only mode, ns, node name, step, task id and status, message id and type,
# byte lengths and tool names. Anything not built below is absent (deny by default); nothing is passed through by
# blocklist. Node and tool names are tenant-chosen text: capped at 128 bytes here, and the host redacts hidden values.
_SHAPE_NAME_BYTES = 128
_SHAPE_MAX_ITEMS = 256


def _shape_name(value):
    """A tenant-chosen node or tool name, cut to 128 bytes; None for anything that is not text."""
    if not isinstance(value, str):
        return None
    return value.encode("utf-8")[:_SHAPE_NAME_BYTES].decode("utf-8", "ignore")


def _shape_id(value):
    """An identifier (task, message, checkpoint): text of at most 128 bytes, else None."""
    return _shape_name(value)


def _shape_int(value):
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _shape_bytes(value):
    try:
        return len(json.dumps(_native_json(value), allow_nan=False).encode("utf-8"))
    except (TypeError, ValueError, RecursionError):
        return 0


def _shape_debug_part(part):
    """A masked debug part as `{type, step, timestamp, payload}` with only ids, node names, steps and a status."""
    kind, payload = part["type"], part["payload"]
    shaped = {}
    if kind in ("task", "task_result"):
        shaped = {"id": _shape_id(payload.get("id")), "name": _shape_name(payload.get("name"))}
        if kind == "task_result":
            shaped["status"] = "error" if payload.get("error") else "ok"
    else:
        metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
        shaped = {"step": _shape_int(metadata.get("step")),
                  "next": [name for name in map(_shape_name, (payload.get("next") or [])[:_SHAPE_MAX_ITEMS]) if name is not None],
                  "tasks": [{"id": _shape_id(task.get("id")), "name": _shape_name(task.get("name"))}
                            for task in (payload.get("tasks") or [])[:_SHAPE_MAX_ITEMS] if isinstance(task, dict)]}
    timestamp = part["timestamp"] if isinstance(part["timestamp"], str) else None
    return {"type": kind, "step": _shape_int(part["step"]), "timestamp": timestamp, "payload": shaped}


def _content_free_frame(mode, namespace, value):
    """One part of LangGraph's own stream (values, updates, messages, custom) for the metadata-only lane: shape only."""
    frame = {"kind": "native", "mode": mode, "ns": list(namespace)}
    if mode == "messages":
        message, metadata = value
        tools = [getattr(message, "name", None)] if getattr(message, "type", None) == "tool" else [
            call.get("name") for call in (getattr(message, "tool_call_chunks", None) or []) if isinstance(call, dict)]
        kind, identity = getattr(message, "type", None), getattr(message, "id", None)
        chunk = {"type": _shape_name(kind) or "", "bytes": len(_text(message).encode("utf-8")),
                 "tool_names": [name for name in map(_shape_name, tools[:_SHAPE_MAX_ITEMS]) if name]}
        if isinstance(identity, str):
            chunk["id"] = _shape_id(identity)
        metadata = metadata if isinstance(metadata, dict) else {}
        frame["text"] = ""
        frame["data"] = [chunk, {key: item for key, item in (("langgraph_node", _shape_name(metadata.get("langgraph_node"))),
                                                           ("langgraph_step", _shape_int(metadata.get("langgraph_step")))) if item is not None}]
    elif mode == "updates":
        nodes = [node for node in value if node not in ("__metadata__", "__interrupt__")] if isinstance(value, dict) else []
        frame["data"] = {"nodes": [{"node": _shape_name(node), "bytes": _shape_bytes(value[node])} for node in nodes[:_SHAPE_MAX_ITEMS]
                                   if isinstance(node, str)]}
    else:  # values, custom
        frame["data"] = {"bytes": _shape_bytes(value)}
    return frame


def _update_node(namespace, node):
    if not namespace:
        return node if isinstance(node, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", node) else "graph"
    # Readable graph path plus a task-specific suffix: bounded, wire-safe and
    # distinct even when long/unsafe labels sanitize to the same prefix.
    label = ".".join([*(part.partition(":")[0] for part in namespace), str(node)])
    label = re.sub(r"[^A-Za-z0-9_.-]", "_", label)
    if not re.match(r"[A-Za-z0-9]", label):
        label = "graph." + label
    identity = json.dumps([*namespace, node], ensure_ascii=True).encode("utf-8")
    return label[:51] + "." + hashlib.sha256(identity).hexdigest()[:12]


def _interrupt_frame(pauses, thread_state):
    """The interrupt frame for native pending interrupts.

    Unmarked (today's frame): one interrupt sends its bare value, several send [{id, value}, ...]. When the request
    asks for `pauseMarker`, the frame names its shape from what was observed ("interrupt" for one, "interrupts" for
    several; static and per-run breakpoints are "breakpoint") and always lists each pending interrupt's id and value,
    so a value shaped like a list or a breakpoint is never misread and a lone pending interrupt keeps its id. A marked
    frame also carries `responseSchemas` ({interrupt id: JSON Schema}) for the interrupts that declared a response_schema.
    """
    entries = [{"id": pause.id, "value": pause.value} for pause in pauses]
    if thread_state.get("pauseMarker") is True:
        frame = {"kind": "interrupt", "pause": "interrupt" if len(entries) == 1 else "interrupts",
                 "value": _json_state(entries)}
        # Native `interrupt(value, response_schema=...)`: its JSON Schema, only for the ids that have one. A schema
        # that is not a plain JSON object or is over SCHEMA_BYTES_MAX is omitted; it never fails the pause.
        schemas = {}
        for pause in pauses:
            schema = getattr(pause, "response_schema", None)
            if not isinstance(schema, dict):
                continue
            try:
                text = json.dumps(schema, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
            except (TypeError, ValueError):
                continue
            if len(text.encode("utf-8")) <= SCHEMA_BYTES_MAX:
                schemas[pause.id] = json.loads(text)
        if schemas:
            frame["responseSchemas"] = schemas
        return frame
    return {"kind": "interrupt", "value": _json_state(pauses[0].value if len(pauses) == 1 else entries)}


def _breakpoint_names(agent):
    """The node names a per-run breakpoint may name: this graph's, and those of its declared subgraphs.

    Natively a run's breakpoint reaches only the graph it is passed to, so a name found only inside a subgraph is
    accepted and never pauses; a name found nowhere stays refused.
    """
    names = set(agent.nodes)
    for _, child in agent.get_subgraphs(recurse=True):
        names.update(child.nodes)
    return names - {"__start__"}


_HIDDEN_CHILD = object()


def _spawned_in(metadata, namespace, checkpoint_id):
    """Whether a child checkpoint was written while the graph at `namespace` stood at `checkpoint_id`.

    The SDK records, in each subgraph checkpoint's metadata, the checkpoint of every parent namespace it ran under, so
    this ties a child's state to one parent step without comparing ids or times. Without that record it is not proven.
    """
    parents = (metadata or {}).get("parents")
    return isinstance(parents, dict) and checkpoint_id is not None and parents.get(namespace) == checkpoint_id


async def _started_child(task, children, saver, snapshot):
    """What a task of `snapshot` says about its child: None when no child of this step has begun, the child's snapshot
    when one has, or _HIDDEN_CHILD when this step's child has checkpoints the adapter cannot read.

    A child counts only when its checkpoints were written under this step of its parent (_spawned_in): a
    checkpointer=True child keeps its state between calls, so an earlier call's checkpoints at the same name are not
    this step's. A scheduled declared child has an empty snapshot even BEFORE it executes; that unstarted namespace is
    compatible with a static pause of the graph holding it. A graph created inside the node call is not declared, so
    its state is not loaded: its checkpoints are looked up in the saver instead, under the name the declared-child
    namespace rule uses (`name:task id`, or the bare name with checkpointer=True).
    """
    configurable = snapshot.config["configurable"]
    namespace = configurable.get("checkpoint_ns", "")
    identity = configurable.get("checkpoint_id")
    prefix = namespace + "|" if namespace else ""
    # A checkpointer=True child keeps a stable name, and so does its path: the task ids of the namespaces above it drop out.
    bare = "|".join(segment.split(":", 1)[0] for segment in (prefix + task.name).split("|"))
    nested = task.state
    if nested is None or not hasattr(nested, "tasks"):
        for child_namespace in dict.fromkeys((f"{prefix}{task.name}:{task.id}", f"{prefix}{task.name}", bare)):
            found = await saver.aget_tuple({"configurable": {"thread_id": configurable["thread_id"],
                                                             "checkpoint_ns": child_namespace}})
            if found is not None and _spawned_in(found.metadata, namespace, identity):
                return _HIDDEN_CHILD
        return None
    actual = nested.config["configurable"].get("checkpoint_ns")
    if actual in (f"{prefix}{task.name}", bare):
        return nested if _spawned_in(nested.metadata, namespace, identity) else None
    if (task.name in children and not nested.tasks and not nested.next and not nested.values
            and nested.created_at is None and actual == f"{prefix}{task.name}:{task.id}"
            and await saver.aget_tuple(nested.config) is None):
        return None
    return nested


async def _pending_children(snapshot, children, saver):
    """(task, child) for each task of `snapshot` that has not completed and whose child has begun (see _started_child).

    A task that completed in this step, such as a sibling that ran a graph built inside its node, is no child to pause.
    """
    saved = await saver.aget_tuple(snapshot.config)
    completed = {task_id for task_id, channel, _ in (saved.pending_writes if saved is not None else None) or ()
                 if channel not in ("__error__", "__interrupt__", "__resume__")}
    started = []
    for task in snapshot.tasks:
        if task.id in completed:
            continue
        found = await _started_child(task, children, saver, snapshot)
        if found is not None:
            started.append((task, found))
    return started


class _StaticPause(dict):
    """{"breakpoint", "node"} as every consumer reads it, plus `nodes`: every node of the superstep the pause matched.

    It serialises as the two-key dict (the wire `value` and the continuation marker); `nodes` reaches only a marked frame.
    """

    def __init__(self, when, matches):
        super().__init__(breakpoint=when, node=min(matches))
        self.nodes = sorted(matches)


_PAUSE_NODES_MAX = 256
_PAUSE_NODE_MAX = 120
_PAUSE_NS_MAX = 2048


def _u16(text):
    """The length of `text` in UTF-16 code units, as the bridge's TypeScript side counts it (a lone surrogate is one)."""
    return sum(2 if ord(char) > 0xFFFF else 1 for char in text)


def _pause_path_fields(pause, leaf):
    """The `ns` and `nodes` a marked breakpoint frame adds, or {} when they do not fit the bridge's bounds.

    `ns` is the SDK namespace of the snapshot that holds the pause (a `name:task` segment per level, a bare `name` for a
    checkpointer=True child, [] at the root). Bounds are in UTF-16 code units, the unit the receiver counts in.
    """
    nodes = getattr(pause, "nodes", None)
    if not nodes or len(nodes) > _PAUSE_NODES_MAX or nodes[0] != pause["node"]:
        return {}
    if any(not isinstance(name, str) or not name or _u16(name) > _PAUSE_NODE_MAX for name in nodes):
        return {}
    namespace = leaf[0] if isinstance(leaf, list) and leaf and isinstance(leaf[0], str) else None
    if namespace is None or _u16(namespace) > _PAUSE_NS_MAX:
        return {}
    segments = namespace.split("|") if namespace else []
    for segment in segments:
        if (not segment or any(char != " " and unicodedata.category(char)[0] in "CZ" for char in segment)
                or segment.startswith(":") or segment.endswith(":") or segment.count(":") > 1):
            return {}
    return {"ns": segments, "nodes": list(nodes)}


async def _child_breakpoint(root, graph, saver, snapshot):
    """The native static pause inside a child of `snapshot` (a declared subgraph, however deeply nested).

    Native pauses the whole run when a child reaches its own compiled `interrupt_before` / `interrupt_after`: the root
    keeps the calling node as its next task and the child's snapshot holds the pause. Returns {"breakpoint", "node"}
    naming the child's node, or None when this is not exactly one static child pause (an interrupt, several paused
    children, or a child that merely stopped). A graph created inside a node is invisible to the adapter, so its
    compiled breakpoint cannot be read: its pause is refused, because Studio cannot be told which node it stopped at.
    `root` is the graph that holds the saver: it reads every namespace's state, whatever its depth.
    """
    children = dict(graph.get_subgraphs())
    started = await _pending_children(snapshot, children, saver)
    if len(started) != 1 or any(task.interrupts for task in snapshot.tasks):
        return None
    task, nested = started[0]
    declared = children.get(task.name)
    if nested is _HIDDEN_CHILD or declared is None:
        return None
    if await _pending_children(nested, dict(declared.get_subgraphs()), saver):
        return await _child_breakpoint(root, declared, saver, nested)
    if any(item.interrupts for item in nested.tasks):
        return None
    # The side of the pause is proven from the child's own checkpoints of this step. The nodes that ran last are the ones
    # next in the checkpoint just before it, when that checkpoint is this step's and exactly one step earlier (the first
    # checkpoint follows only the start). Where that is not proven, a child with interrupt_after cannot be labelled:
    # durability "exit" saves only the last checkpoint, and a checkpointer=True child's earlier call is not this step's.
    metadata = nested.metadata
    if not isinstance(metadata, dict) or not isinstance(metadata.get("step"), int):
        return None
    namespace = snapshot.config["configurable"].get("checkpoint_ns", "")
    identity = snapshot.config["configurable"].get("checkpoint_id")
    updated = set()
    if nested.parent_config is not None:
        previous = await root.aget_state(nested.parent_config)
        if (isinstance(previous.metadata, dict) and previous.metadata.get("step") == metadata["step"] - 1
                and _spawned_in(previous.metadata, namespace, identity)):
            updated = set(previous.next) - {"__start__"}
        elif declared.interrupt_after_nodes:
            return None
    elif metadata["step"] != 0 and declared.interrupt_after_nodes:
        return None
    for when, nodes, configured in (("after", updated, declared.interrupt_after_nodes),
                                    ("before", nested.next, declared.interrupt_before_nodes)):
        matches = set(nodes) if configured == "*" else set(nodes).intersection(configured)
        if matches:
            return _StaticPause(when, matches)
    return None


async def _pause_leaf(graph, snapshot, saver):
    """[checkpoint namespace, checkpoint id] of the snapshot a static pause of `snapshot` sits in.

    That is the root snapshot itself, or the one child (however deeply nested) that holds the pause, following the same
    descent as `_child_breakpoint`. Two pauses in one root step share the root checkpoint and differ here.
    """
    children = dict(graph.get_subgraphs())
    started = await _pending_children(snapshot, children, saver)
    if len(started) == 1:
        task, nested = started[0]
        declared = children.get(task.name)
        if nested is not _HIDDEN_CHILD and declared is not None:
            return await _pause_leaf(declared, nested, saver)
    return _root_leaf(snapshot)


def _root_leaf(snapshot):
    """The `_pause_leaf` value of a pause that sits in the root snapshot itself."""
    configurable = snapshot.config["configurable"]
    return [configurable.get("checkpoint_ns", ""), configurable.get("checkpoint_id")]


async def _static_breakpoint(graph, snapshot, updated, saver):
    """The static pause of a root snapshot as {"breakpoint", "node"}, or None when it is not one.

    Several nodes of one superstep are one pause, reported by the first node; resuming runs them all, as natively.
    """
    children = dict(graph.get_subgraphs())
    if await _pending_children(snapshot, children, saver):
        return await _child_breakpoint(graph, graph, saver, snapshot)
    for task in snapshot.tasks:
        if task.interrupts:
            return None
    for when, nodes, configured in (("after", updated, graph.interrupt_after_nodes),
                                    ("before", snapshot.next, graph.interrupt_before_nodes)):
        matches = set(nodes) if configured == "*" else set(nodes).intersection(configured)
        if matches:
            return _StaticPause(when, matches)
    return None


def _resume_command(agent, value, interrupt_ids=(), *, wire_shapes=False):
    """Adapter-local envelope in resume; ordinary JSON answers stay opaque.

    resume_map maps pending Interrupt IDs to answers (a subset is allowed), and
    cannot be combined with resume. Goto adds work, not cancellation of tasks.
    Validate the whole command before streaming so refusal cannot apply updates.
    wire_shapes (resumes only; state edits and seeds stay dict/str-only) also
    takes native Command's other shapes: update as [key, value] pairs and goto
    entries {"node", "input"} as Send(node, input).
    """
    from langgraph.types import Command, Send

    if not isinstance(value, dict) or "__omega_command__" not in value:
        return Command(resume=value)
    fields = value["__omega_command__"]
    if (set(value) != {"__omega_command__"} or not isinstance(fields, dict)
            or not fields or set(fields) - {"resume", "resume_map", "update", "goto", "graph"}
            or not {"resume", "resume_map", "update", "goto"}.intersection(fields)):
        raise ValueError("Invalid LangGraph command envelope")
    if fields.get("graph") is not None:
        raise ValueError("Parent graph commands are unsupported")
    if "resume" in fields and fields["resume"] is None:
        raise ValueError("Expected a non-null LangGraph resume value")
    if "resume_map" in fields:
        values = fields["resume_map"]
        if ("resume" in fields or not isinstance(values, dict) or not values
                or any(not isinstance(key, str) or key not in interrupt_ids for key in values)):
            raise ValueError("Expected a map of pending LangGraph interrupt IDs")
        fields = {**fields, "resume": values}
        del fields["resume_map"]
    if wire_shapes:
        fields = _wire_command_fields(agent, fields)
    if "update" in fields:
        if not isinstance(fields["update"], dict) and not (wire_shapes and isinstance(fields["update"], list)):
            raise ValueError("Expected a LangGraph state update object")
        # Only schema-declared state channels are editable, never SDK routing
        # channels or managed values. Validate before a single atomic Command.
        declared = agent.builder.schemas[agent.builder.state_schema]
        keys = fields["update"] if isinstance(fields["update"], dict) else [key for key, _ in fields["update"]]
        if any(key not in declared or key not in agent.builder.channels for key in keys):
            raise ValueError("Invalid LangGraph state update keys")
    if "goto" in fields:
        # Sends were checked against declared nodes by _wire_command_fields.
        targets = fields["goto"] if isinstance(fields["goto"], list) else [fields["goto"]]
        if (not isinstance(fields["goto"], (str, list)) and not wire_shapes
                or any(node not in agent.nodes if isinstance(node, str) else not isinstance(node, Send)
                       for node in targets)):
            raise ValueError("Expected compiled LangGraph node names")
    return Command(**fields)


def _wire_command_fields(agent, fields):
    """A resume's JSON update pairs become tuples and goto {node, input} become Send.

    Native Command only reads an update list whose items are real tuples (a JSON
    list of lists would fall to the root channel), so pairs are tuple-ized here.
    A single-value channel (LastValue, or a guarded ephemeral/untracked one)
    written twice in one Command poisons the native thread (InvalidUpdateError
    on every later read): refuse it before any write. Reducer, Topic, Delta and
    AnyValue channels take several values, as natively. An empty pair list is
    native's no-op update, and so is an empty object (langgraph/types.py
    Command._update_as_tuples); with no resume and no goto target either is no command
    at all (native Command then fails), so it is refused.
    """
    from langgraph.channels.ephemeral_value import EphemeralValue
    from langgraph.channels.last_value import LastValue, LastValueAfterFinish
    from langgraph.channels.untracked_value import UntrackedValue
    from langgraph.types import Send

    def single_value(channel):
        return (isinstance(channel, (LastValue, LastValueAfterFinish))
                or isinstance(channel, (EphemeralValue, UntrackedValue)) and channel.guard)

    fields = dict(fields)
    if fields.get("update") == {} and "resume" not in fields and fields.get("goto") in (None, []):
        raise ValueError("Expected a LangGraph command with an effect")
    if isinstance(fields.get("update"), list):
        pairs = fields["update"]
        if any(not isinstance(pair, list) or len(pair) != 2 or not isinstance(pair[0], str) or not pair[0]
               for pair in pairs):
            raise ValueError("Expected LangGraph state update [key, value] pairs")
        if not pairs and "resume" not in fields and fields.get("goto") in (None, []):
            raise ValueError("Expected a LangGraph command with an effect")
        keys = [key for key, _ in pairs]
        if any(keys.count(key) > 1 and single_value(agent.builder.channels.get(key)) for key in set(keys)):
            raise ValueError("A LangGraph channel without a reducer takes one value per step")
        fields["update"] = [(key, value) for key, value in pairs]
    if "goto" in fields:
        if fields["goto"] == []:
            raise ValueError("Expected a LangGraph goto node name, Send, or a non-empty list of them")

        def send(target):
            if not isinstance(target, dict):
                return target
            if (set(target) != {"node", "input"} or not isinstance(target["node"], str)
                    or target["node"] not in agent.nodes or target["node"] in ("__start__", "__end__")):
                raise ValueError("Expected a LangGraph Send of {node, input} to a declared node")
            return Send(target["node"], target["input"])

        goto = fields["goto"]
        fields["goto"] = [send(target) for target in goto] if isinstance(goto, list) else send(goto)
    return fields


def _state_edit_intent(path):
    try:
        intent = json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return None
    if (isinstance(intent, list) and len(intent) == 3
            and isinstance(intent[0], str) and intent[0]
            and (intent[1] is None or isinstance(intent[1], str) and intent[1])
            and isinstance(intent[2], str) and re.fullmatch(r"[0-9a-f]{32}", intent[2])):
        return intent
    return None


def _state_edit_head(saved, thread_id, intent):
    """Only a bridge intent's immediate root update can recover a lost marker."""
    if saved is None or intent is None or intent[0] != thread_id or saved.metadata.get("source") != "update":
        return False
    current = saved.config["configurable"]
    if (current.get("thread_id") != thread_id or current.get("checkpoint_ns") != ""
            or current.get("checkpoint_id") == intent[1]):
        return False
    if saved.parent_config is None:
        return intent[1] is None
    parent = saved.parent_config["configurable"]
    return (parent.get("thread_id") == thread_id and parent.get("checkpoint_ns") == ""
            and parent.get("checkpoint_id") == intent[1])


def _publish_marker(path, payload):
    """Replace a pause or refusal marker atomically and durably: the old marker or the whole new one, never a partial file."""
    descriptor, temporary = tempfile.mkstemp(prefix="." + path.stem + "-", dir=path.parent)
    temporary = Path(temporary)
    try:
        with os.fdopen(descriptor, "w") as handle:
            handle.write(json.dumps(payload))
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        _sync_directory(path.parent)  # The marker is already published: a failed sync is reported, never raised past it.
    finally:
        temporary.unlink(missing_ok=True)


def _sync_directory(directory):
    """Make a rename or unlink in `directory` durable; a failure is logged by type and does not raise."""
    try:
        descriptor = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    except OSError as error:
        print("marker directory sync failed (" + type(error).__name__ + ")", file=sys.stderr)


def _remove_marker(path):
    """Remove a pause marker and make the removal durable."""
    try:
        path.unlink()
    except FileNotFoundError:
        return
    _sync_directory(path.parent)


def _publish_state_edit_intent(path, payload):
    # Publish and fsync BEFORE the SDK can commit. Atomic rename also preserves
    # an older intent if this process dies while preparing its replacement.
    descriptor, temporary = tempfile.mkstemp(prefix=".state-edit-intent-", dir=path.parent)
    temporary = Path(temporary)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)


async def _edit_state(agent, graph, saver, config, value, refused, intent_path, replaying=False):
    """Native update_state; return None without writes for unsupported interrupts."""
    fields = value["__omega_command__"]
    continuing = "continue" in fields
    if (set(value) != {"__omega_command__"}
            or set(fields) - {"update", "as_node", "checkpoint_id", "continue", "checkpoint_ns"}
            or "update" not in fields
            or continuing and (fields["continue"] is not True or "checkpoint_id" not in fields)):
        raise ValueError("Invalid LangGraph state edit envelope")
    namespace = fields.get("checkpoint_ns", "")
    # A checkpoint of a namespace's own history is named like a replay's: a bare `name` (a checkpointer=True child) is allowed there too.
    historical_id = bool(namespace) and not continuing and isinstance(fields.get("checkpoint_id"), str)
    if not (valid_replay_namespace if historical_id else valid_checkpoint_namespace)(namespace) or namespace and continuing:
        raise ValueError("Invalid LangGraph state edit namespace")
    if namespace:  # Validated against the TARGET subgraph's schema and nodes, not the root's.
        return await _edit_subgraph_state(graph, saver, config, fields, namespace, refused, replaying)
    functional = _is_functional(agent)
    if functional:
        # An entrypoint has one value, not channels: native update_state takes any JSON return value.
        json_value(fields["update"])
        if fields["update"] is None or ("as_node" in fields and (
                not isinstance(fields["as_node"], str) or fields["as_node"] not in agent.nodes)):
            raise ValueError("Expected a JSON entrypoint value and the entrypoint's own node name")
    else:
        # Reuse the command's declared-channel validation before any saver write.
        _resume_command(agent, {"__omega_command__": {"update": fields["update"]}})
        if continuing and (not fields["update"] or any(key.startswith("__") for key in fields["update"])):
            raise ValueError("Expected changed public LangGraph state channels")
        node = fields.get("as_node")
        if isinstance(node, str) and node and not node.startswith("__") and node not in agent.builder.nodes:
            raise _UnknownStateNode()
        if "as_node" in fields and (not isinstance(fields["as_node"], str)
                                    or fields["as_node"] not in agent.builder.nodes
                                    or continuing and not graph.nodes[fields["as_node"]].flat_writers):
            raise ValueError("Expected a declared writable LangGraph state edit node")
    lookup = _state_edit_lookup(config, "")
    if "checkpoint_id" in fields:
        checkpoint_id = fields["checkpoint_id"]
        if not isinstance(checkpoint_id, str) or not checkpoint_id:
            raise ValueError("Expected an SDK checkpoint ID")
        lookup["configurable"]["checkpoint_id"] = checkpoint_id
        saved = await saver.aget_tuple(lookup)
        if (saved is None or saved.config["configurable"]["checkpoint_id"] != checkpoint_id
                or saved.config["configurable"].get("thread_id") != config["configurable"]["thread_id"]
                or saved.config["configurable"].get("checkpoint_ns") != ""):
            raise ValueError("Checkpoint not found in this thread's root namespace")
    # A historical selection must obey the same refusal/origin policy as the head.
    selected = await graph.aget_state(lookup, subgraphs=True)
    checkpoint = [config["configurable"]["thread_id"], selected.config["configurable"].get("checkpoint_id")]
    unproven = refused == checkpoint or continuing and any(task.interrupts or getattr(task.state, "created_at", None) is not None
                                                           for task in selected.tasks)
    if not unproven and any(task.interrupts for task in selected.tasks):
        unproven = functional or not await _interrupt_tasks(graph, selected, saver, allow_runtime=True)
        # A proof that ran out of its budget decided nothing: the edit answers pause_proof_timeout, as the first proof of the request does.
        if unproven and not functional and _PROOF_UNDECIDED.get():
            raise _PauseProofUndecided("The LangGraph pause could not be checked in time")
    if unproven:
        return None
    # Do not infer bridge ownership from metadata.source: native updates use the
    # same source. Avoid depending on unverified SDK config-metadata propagation.
    intent = [checkpoint[0], checkpoint[1], secrets.token_hex(16)]
    root = {"configurable": {"thread_id": checkpoint[0], "checkpoint_ns": ""}}
    before = await saver.aget_tuple(root)
    before_id = before.config["configurable"]["checkpoint_id"] if before is not None else None
    previous_intent = intent_path.read_bytes() if intent_path.is_file() else None
    _publish_state_edit_intent(intent_path, json.dumps(intent).encode())
    try:
        edited = await graph.aupdate_state(lookup, fields["update"], as_node=fields.get("as_node"))
    except BaseException:
        # Validation failures must preserve the previous continuation verbatim.
        # Cancellation may follow an SDK commit: keep its provenance only when THIS
        # attempt advanced the head; an unchanged head (e.g. a pre-existing native
        # update on the same base) must never be adopted as a bridge edit.
        head = await saver.aget_tuple(root)
        advanced = head is not None and head.config["configurable"]["checkpoint_id"] != before_id
        if not (advanced and _state_edit_head(head, checkpoint[0], intent)):
            if previous_intent is None:
                intent_path.unlink(missing_ok=True)
            else:
                _publish_state_edit_intent(intent_path, previous_intent)
        raise
    # Test-only child termination at the durable SDK commit, before any marker/frame.
    if os.environ.get("LANGGRAPH_BRIDGE_TEST_CRASH_AFTER_STATE_EDIT_COMMIT") == "1":
        os._exit(97)
    return await graph.aget_state(edited)


def _subgraph_namespaces(snapshot):
    found = set()
    for task in snapshot.tasks:
        nested = task.state
        if nested is not None and hasattr(nested, "tasks"):
            found.add(nested.config["configurable"].get("checkpoint_ns", ""))
            found |= _subgraph_namespaces(nested)
    return found


def _unproven_pause():
    """The error of an edit whose root pause could not be proven: the retryable undecided one when the proof ran out of time, else a refusal."""
    if _PROOF_UNDECIDED.get():
        return _PauseProofUndecided("The LangGraph pause could not be checked in time")
    return ValueError("The root pause is not one the bridge can prove")


async def _edit_subgraph_state(graph, saver, config, fields, namespace, refused, replaying=False):
    """Native update_state on a subgraph checkpoint namespace, exactly as the SDK does it.

    The write lands in that namespace only: the root head does not advance, so no root edit marker or
    intent is written. The next resume continues the subgraph from the new checkpoint. The SDK validates
    the namespace (an unknown one raises ValueError) and the node (it must belong to that subgraph).
    """
    thread = config["configurable"]["thread_id"]
    head = await graph.aget_state({**config, "configurable": {**config["configurable"], "checkpoint_ns": ""}},
                                  subgraphs=True)
    if refused == [thread, head.config["configurable"].get("checkpoint_id")]:
        return None
    selected = fields.get("checkpoint_id") if "checkpoint_id" in fields else None
    historical = "checkpoint_id" in fields and selected != head.config["configurable"].get("checkpoint_id")
    lookup = _state_edit_lookup(config, namespace)
    # Checked before any pause proof: a request that is invalid keeps its own code, whatever time the proof would have.
    # The SDK validates the node against the subgraph; the update keys must be that subgraph's own channels. The target is
    # found by its declared path (a node name per level, as the SDK names recursive subgraphs), whatever its depth.
    declared = "|".join(part.split(":")[0] for part in namespace.split("|"))
    subgraph = next((child for name, child in graph.get_subgraphs(namespace=declared, recurse=True) if name == declared), None)
    builder = getattr(subgraph, "builder", None)
    update = fields["update"]
    if builder is None or not isinstance(update, dict) or any(
            not isinstance(key, str) or key not in builder.schemas[builder.state_schema] or key not in builder.channels
            for key in update):
        raise ValueError("Invalid LangGraph subgraph state update keys")
    if "as_node" in fields and (not isinstance(fields["as_node"], str) or fields["as_node"] not in builder.nodes):
        raise ValueError("Expected a declared writable LangGraph state edit node")
    if historical:
        # A checkpoint of this namespace's own history: native update_state there writes a child of that checkpoint (subgraph time
        # travel). The namespace's own saver row proves the id, so a root id, another namespace's id or an unknown id is refused
        # before any write (native would write an orphan for each).
        unknown = _PublicValueError("Unknown LangGraph checkpoint id for this subgraph namespace")
        if not isinstance(selected, str) or not selected or not namespace:
            raise unknown
        if replaying:
            # The next resume proves the replayed checkpoint, not the head this edit would be proven against (an idle head proves
            # nothing). Refused before any write: the two proofs would not be about the same pause.
            raise _PublicValueError("A subgraph checkpoint cannot be edited while a replayed pause is waiting")
        lookup = {**lookup, "configurable": {**lookup["configurable"], "checkpoint_id": selected}}
        found = await saver.aget_tuple(lookup)
        if found is None or {key: found.config["configurable"].get(key) for key in ("thread_id", "checkpoint_ns", "checkpoint_id")} != {
                "thread_id": thread, "checkpoint_ns": namespace, "checkpoint_id": selected}:
            raise unknown
        # An idle root has nothing to prove. A paused root must be one the bridge can answer AFTER this edit, so the next resume's own
        # proof runs now, on the fork the edit would write, before anything is written. Several pending pauses are not proven
        # (their edit chains and forks are not walked), so they refuse here, as the resume would.
        if head.next:
            checkpoint = await saver.aget_tuple(head.config)
            pending = _active_interrupt_tasks(head, checkpoint) if checkpoint is not None else ()
            if len(pending) != 1 or len(pending[0].interrupts) != 1:
                raise ValueError("The root pause is not one the bridge can prove")
            _PROOF_UNDECIDED.set(False)
            if await _interrupt_task(graph, head, saver, allow_runtime=True, pretend={namespace: found}) is None:
                raise _unproven_pause()
    else:
        # A bare name (a checkpointer=True child) is a replay-style namespace: only an edit at a checkpoint of its own history may name it.
        if not valid_checkpoint_namespace(namespace):
            raise ValueError("Invalid LangGraph state edit namespace")
        # The SDK would write a well-formed but unknown "node:task" namespace as a brand-new orphan checkpoint.
        # Only a namespace with a persisted subgraph checkpoint under the current root head may be edited.
        if namespace not in _subgraph_namespaces(head):
            raise ValueError("Unknown LangGraph subgraph namespace")
        # Refuse before any write what the next root resume could not prove: a namespace without a persisted head, or a root pause the bridge cannot already answer. Native resumes every other case, and a
        # refused edit must leave the thread answerable.
        subgraph_head = await saver.aget_tuple(lookup)
        if subgraph_head is None:
            raise ValueError("Only an edit of a persisted subgraph namespace is supported")
        _PROOF_UNDECIDED.set(False)
        if not await _interrupt_tasks(graph, head, saver, allow_runtime=True):
            raise _unproven_pause()
    edited = await graph.aupdate_state(lookup, fields["update"], as_node=fields.get("as_node"))
    # Test-only child termination at the durable SDK commit of a subgraph edit, before any frame.
    if os.environ.get("LANGGRAPH_BRIDGE_TEST_CRASH_AFTER_STATE_EDIT_COMMIT") == "1":
        os._exit(97)
    return await graph.aget_state(edited)


def _state_edit_marker(path):
    try:
        marked = json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        # A missing/torn publication cannot hide the SDK's durable update head.
        return None
    if (isinstance(marked, list) and len(marked) in (2, 3)
            and all(isinstance(value, str) and value for value in marked[:2])
            and (len(marked) == 2 or marked[2] == "consumed")):
        return marked
    return None


async def _settle_state_edit(path, saver, config, *, completed=True):
    """Discard stale edits; only a completed stream may consume an unchanged head."""
    current = config["configurable"]
    checkpoint_id, thread_id = current.get("checkpoint_id"), current["thread_id"]
    head = await saver.aget_tuple({"configurable": {"thread_id": thread_id, "checkpoint_ns": ""}})
    head_marker = [thread_id, head.config["configurable"]["checkpoint_id"]] if head is not None else None
    marked_checkpoint = _state_edit_marker(path)
    intent_path = path.with_name("state-edit-intent.json")
    owned_head = _state_edit_head(head, thread_id, _state_edit_intent(intent_path))
    if not completed:
        # A failed/cancelled stream may already have persisted a descendant.
        # Keep provenance only while its edit is still the root head, without
        # consuming that edit when execution never advanced beyond it.
        if not owned_head:
            intent_path.unlink(missing_ok=True)
        if marked_checkpoint is None or marked_checkpoint[:2] != head_marker:
            path.unlink(missing_ok=True)
        return
    if not owned_head:
        intent_path.unlink(missing_ok=True)
    if (head is not None and head.metadata.get("source") == "update"
            and (owned_head or marked_checkpoint is not None and marked_checkpoint[:2] == head_marker)
            and (checkpoint_id is None or checkpoint_id == head_marker[1])):
        # Native None at END can leave the update checkpoint unchanged. Remember
        # consumption there, otherwise SDK-based recovery would override input forever.
        path.write_text(json.dumps([*head_marker, "consumed"]))
        return
    # A historical replay/resume may pause without advancing the edited head.
    if (checkpoint_id is None or marked_checkpoint is None
            or marked_checkpoint[:2] == [thread_id, checkpoint_id]
            or (head is not None and marked_checkpoint[:2] != head_marker)):
        path.unlink(missing_ok=True)


def _recursion_failure(error):
    """LangGraph Platform shows the native error type; the SDK's text names the limit and how to raise it."""
    detail = " ".join(str(error).split())
    return {"kind": "error", "code": "recursion_limit",
            "message": ("GraphRecursionError: " + detail)[:300].rstrip() if detail.isprintable() else "GraphRecursionError"}


# LangGraph Platform names a graph's default assistant uuid5(NAMESPACE_GRAPH, graph id): langgraph-api 0.18.3
# langgraph_api/graph.py:57 (the constant) and :91 (the use). The docs' example pair is `agent` ->
# fe096781-5601-53d2-b2f6-0d3403f7e9ca; the test pins it.
NAMESPACE_GRAPH = uuid.UUID("6ba7b821-9dad-11d1-80b4-00c04fd430c8")


def _run_identity(thread_state):
    """The platform's run identity for a run's configurable: run_id, graph_id and the graph's default assistant_id.

    langgraph_runtime_inmem/ops.py Runs.put merges these keys LAST, so they override user-sent ones, and
    runtime.server_info reads assistant_id and graph_id (langgraph pregel/main.py _build_server_info). Only a run
    has an identity: history, seed, store and copy reads carry no runId and stay thread_id only. The top-level
    config["run_id"] is not set here: _native_events owns it and LangChain needs it to be a UUID.
    """
    run_id, entry = thread_state.get("runId"), thread_state.get("entryId")
    if not isinstance(run_id, str) or not run_id or not isinstance(entry, str) or not entry:
        return {}
    return {"run_id": run_id, "graph_id": entry, "assistant_id": str(uuid.uuid5(NAMESPACE_GRAPH, entry))}


def _state_edit_lookup(config, namespace):
    """A state edit is not a run: the platform's threads.update config holds thread_id and graph_id only
    (langgraph_runtime_inmem/ops.py:1990-2008), so the update checkpoint carries no run_id or assistant_id."""
    configurable = {key: value for key, value in config["configurable"].items() if key not in ("run_id", "assistant_id")}
    return {**config, "configurable": {**configurable, "checkpoint_ns": namespace}}


class _AuthUser(dict):
    """The authenticated user: dict access and the attributes of langgraph_sdk's BaseUser."""

    identity = property(lambda self: self["identity"])
    permissions = property(lambda self: self["permissions"])
    display_name = property(lambda self: self.get("display_name", self["identity"]))
    is_authenticated = True

    def __repr__(self):  # the default dict repr would print the email and display name when graph code logs its configurable
        return f"_AuthUser(identity={self['identity']!r})"

    __str__ = __repr__


def _without_auth(config):
    """A config with no `langgraph_auth_` key in its configurable or metadata."""
    config = dict(config)
    for field in ("configurable", "metadata"):
        if isinstance(config.get(field), dict):
            config[field] = {key: value for key, value in config[field].items() if not str(key).startswith("langgraph_auth_")}
    return config


def _auth_stripping_saver(base=None):
    """A saver class that never sees the auth keys: `get_checkpoint_metadata` copies str configurable values into
    checkpoint metadata, which would persist `langgraph_auth_user_id`. `base` is the backend's saver class (SQLite by
    default); every write path (async and sync put and put_writes) gets the config without the keys."""
    if base is None:
        from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver as base

    class Saver(base):
        def __init__(self, conn, *args, **kwargs):
            # The project's checkpointer.serde serializer (checkpointer_serde.py), or LangGraph's default when it sets none.
            from omega_bridge import checkpointer_serde

            if checkpointer_serde.serde() is not None:
                kwargs["serde"] = checkpointer_serde.serde()
            super().__init__(conn, *args, **kwargs)

        async def aput(self, config, checkpoint, metadata, new_versions):
            return await super().aput(_without_auth(config), checkpoint, metadata, new_versions)

        async def aput_writes(self, config, writes, task_id, task_path=""):
            return await super().aput_writes(_without_auth(config), writes, task_id, task_path)

        def put(self, config, checkpoint, metadata, new_versions):
            return super().put(_without_auth(config), checkpoint, metadata, new_versions)

        def put_writes(self, config, writes, task_id, task_path=""):
            return super().put_writes(_without_auth(config), writes, task_id, task_path)

    return Saver


def _config(thread_state):
    settings = thread_state.get("configurable", {})
    if not valid_configurable(settings, check_size=False):  # admission already sized the request bytes
        raise ValueError("Invalid LangGraph configurable settings")
    thread_id = thread_state["threadId"] if thread_state["threadId"] is not None else thread_state["runId"]
    config = {"configurable": {**settings, "thread_id": thread_id, **_run_identity(thread_state)}}
    user = thread_state.get("serverAuthUser")
    if user is not None:
        # LangGraph Platform's keys, for this invocation only; clients cannot set them (valid_configurable refuses
        # the prefix) and the saver never stores them (_auth_stripping_saver).
        config["configurable"].update(langgraph_auth_user=_AuthUser(user), langgraph_auth_user_id=user["identity"],
                                      langgraph_auth_permissions=list(user["permissions"]))
    if "recursionLimit" in thread_state:
        if not valid_recursion_limit(thread_state["recursionLimit"]):
            raise ValueError("Invalid LangGraph recursion limit")
        config["recursion_limit"] = thread_state["recursionLimit"]
    return config


async def _run_checkpoint(saver, config, on_start, checkpoint_id=...):
    if checkpoint_id is not ...:
        raise ValueError("Run checkpoint overrides are unsupported")
    if on_start is not None:
        saved = await saver.aget_tuple(config)
        on_start(saved.config["configurable"]["checkpoint_id"] if saved is not None else None)


def _context_options(agent, thread_state):
    if "context" not in thread_state:
        return {}
    from pydantic import TypeAdapter

    context = thread_state["context"]
    if agent.context_schema is None:
        # No declared schema: LangGraph's own pass-through. The value is the caller's, given to Runtime.context as
        # is and not interpreted; the host already applied configurable's limits (bootstrap valid_passthrough_context).
        if not valid_configurable(context, check_size=False):
            raise ValueError("Expected JSON LangGraph context")
        return {"context": context}
    if not isinstance(context, dict):
        raise ValueError("Expected declared LangGraph context")
    # Validate without forwarding Pydantic's possibly filtered/coerced result.
    TypeAdapter(agent.context_schema).validate_json(json.dumps(context, allow_nan=False), strict=True)
    return {"context": context}


STATELESS_PAUSE_CAP = 100
STATELESS_PAUSE_TTL_SECONDS = 7 * 24 * 3600
_KEPT_PAUSE = "kept-pause.json"
_EXPIRED_PAUSE = "deleted-pause.json"


def _deployment_root(directory):
    """`<root>` of a data dir shaped `<root>/adapters/<entry>/{runs,threads}/<id>`, or None for any other shape."""
    parts = directory.parts
    if len(parts) < 5 or parts[-4] != "adapters" or parts[-2] not in ("runs", "threads"):
        return None
    return directory.parents[3]


def _kept_pauses(thread_state):
    """Every kept stateless pause record in this deployment: (record path, run directory, parsed record).

    A data dir of any other shape than the bridge's own layout has no deployment root, so it has no kept pauses.
    """
    root = _deployment_root(Path(thread_state["dataDir"]))
    found = []
    if root is None:
        return found
    # A kept pause lives on the durable thread named by its run id (the bridge moves it there when the run ends).
    for path in sorted(root.glob("adapters/*/threads/*/" + _KEPT_PAUSE)):
        try:
            if path.is_symlink() or path.parent.is_symlink():
                continue
            record = json.loads(path.read_text())
            if isinstance(record, dict) and isinstance(record.get("runId"), str) and isinstance(record.get("createdAt"), (int, float)):
                found.append((path, path.parent, record))
        except (OSError, ValueError):
            continue
    return found


async def _expire_kept_pauses(thread_state):
    """Delete, as the run asked, every kept pause older than the TTL; the run directory then says `pause_expired`."""
    import time

    own = Path(thread_state["dataDir"])
    for path, run_directory, record in _kept_pauses(thread_state):
        if run_directory == own or time.time() - record["createdAt"] < STATELESS_PAUSE_TTL_SECONDS:
            continue
        database = run_directory / "checkpoints.sqlite3"
        kept = {"entryId": record.get("entryId"), "threadId": record["runId"], "runId": record["runId"]}
        postgres = persistence.active_target() is not None
        if (postgres and isinstance(kept["entryId"], str)) or (not postgres and database.is_file() and not database.is_symlink()):
            async with _checkpointer(database, kept) as saver:
                await saver.setup()
                await saver.adelete_thread(record["runId"])
        (run_directory / _EXPIRED_PAUSE).write_text(json.dumps({"runId": record["runId"], "deleted": "pause_expired"}))
        path.unlink(missing_ok=True)


@asynccontextmanager
async def _stateless_checkpoints(saver, thread_state, keep=None):
    """Remove only this run's native rows, after SDK execution has settled.

    A run that ended at an interrupt (`keep["paused"]`) keeps them: its pause is answered, cancelled, expired or erased
    later, and every one of those deletes through the same path as any other row.
    """
    keep = keep if keep is not None else {"paused": False}
    # A thread that holds a kept stateless pause is still a delete-after-run run: it deletes when the answer completes it.
    kept_thread = (thread_state["threadId"] is not None and "dataDir" in thread_state
                   and (Path(thread_state["dataDir"]) / _KEPT_PAUSE).is_file())
    if thread_state["threadId"] is not None and not kept_thread:
        yield
        return
    import asyncio

    await saver.setup()
    if "dataDir" in thread_state:
        await _expire_kept_pauses(thread_state)
    try:
        yield
    finally:
        if keep["paused"]:
            return
        if "dataDir" in thread_state:
            (Path(thread_state["dataDir"]) / _KEPT_PAUSE).unlink(missing_ok=True)  # Answered or ended: no pause is left.
        # Keep deletion alive through every cancellation that arrives while cleanup
        # is running; propagate the cancellation only once deletion has settled.
        cleanup = asyncio.create_task(saver.adelete_thread(thread_state["threadId"] or thread_state["runId"]))
        cancelled = None
        while True:
            try:
                await asyncio.shield(cleanup)
                break
            except asyncio.CancelledError as error:
                if cleanup.done():
                    cleanup.result()  # A deletion failure outranks the cancellation that raced it.
                    raise
                cancelled = error
        if cancelled is not None:
            raise cancelled


async def run(agent: object, input: object, thread_state: dict[str, object], *, on_start=None, on_state_edit=None):
    """Run, resume, or edit via resume={"__omega_command__": {"update": {...}}}.

    Idle edits accept optional as_node/checkpoint_id and execute no nodes. They
    return updated values in a final frame, preceded by checkpoint identity when
    requested. The next plain run continues the edited head without reinjecting
    input. At dynamic interrupts, selector-free update-only envelopes retain
    Command(update=...) semantics; resume/resume_map/goto envelopes are unchanged.
    With continue=True and an explicit root checkpoint_id, an advertised entry
    instead streams native None from the newly edited checkpoint in this run.
    """
    from langgraph.errors import GraphRecursionError
    from langgraph.types import Interrupt

    resume = thread_state.get("resume")
    functional = _is_functional(agent)
    fields = resume.get("__omega_command__") if isinstance(resume, dict) else None
    continuing_edit = isinstance(fields, dict) and "continue" in fields
    if continuing_edit and (thread_state.get("threadId") is None or not supports_state_edit_continue(agent)):
        yield {"kind": "error", "message": "State edit continuation is unsupported for this entry",
               "code": "state_edit_continue_unsupported"}
        return
    if not functional and not isinstance(input, dict):
        raise TypeError("Expected the graph's native JSON state input")
    if functional:
        json_value(input)  # Forward JSON as-is; None retains the SDK's own meaning.
        if thread_state.get("checkpoint_ns"):
            yield {"kind": "error", "message": "Functional entries have only the root checkpoint_ns",
                   "code": "unsupported_functional_command"}
            return
        if isinstance(resume, dict) and "__omega_command__" in resume:
            fields = resume["__omega_command__"]
            # Native Pregel ignores goto on an entrypoint, so name it rather than drop it silently.
            refused = ("goto" if isinstance(fields, dict) and "goto" in fields
                       else "graph" if isinstance(fields, dict) and "graph" in fields else None)
            if refused is not None:
                yield {"kind": "error", "message": f"Functional entries do not support {refused} routing",
                       "code": "unsupported_functional_command"}
                return
            if (set(resume) != {"__omega_command__"} or not isinstance(fields, dict) or not fields
                    or set(fields) - {"resume", "resume_map", "update", "as_node", "checkpoint_id", "continue"}
                    or ("update" in fields and {"resume", "resume_map"}.intersection(fields))):
                yield {"kind": "error", "message": "Functional entries support resume answers, ID maps and state value edits",
                       "code": "unsupported_functional_command"}
                return
    run_breakpoints = {name: thread_state[key] for key, name in (("interruptBefore", "interrupt_before_nodes"),
                                                                  ("interruptAfter", "interrupt_after_nodes")) if key in thread_state}
    if run_breakpoints and (functional or continuing_edit or any(
            value != "*" and (not isinstance(value, list) or not set(value) <= _breakpoint_names(agent))
            for value in run_breakpoints.values())):
        yield {"kind": "error", "message": "Per-run breakpoints name a node this graph does not have", "code": "invalid_breakpoint"}
        return
    if not _checkpointer_loadable(agent):
        raise ValueError("Unsupported graph checkpointer")
    config = _config(thread_state)
    durability = thread_state.get("durability", "sync")
    if durability not in ("exit", "async", "sync") or continuing_edit and durability != "sync":
        raise ValueError("Invalid LangGraph durability")
    stream_modes = thread_state.get("streamModes", [])
    if not isinstance(stream_modes, list) or any(mode not in ("debug", "tasks", "events") for mode in stream_modes):
        raise ValueError("Invalid LangGraph stream modes")
    # Native stream payloads (`nativeStreams`): whole on the content lane; on the metadata-only lane only their content-free
    # shape (`_content_free_frame`, `_shape_debug_part`): mode, namespace, node names, steps, ids, byte lengths, tool names.
    native_streams = thread_state.get("nativeStreams") is True
    native_content = thread_state["contentLane"] is True
    native_debug = native_streams and thread_state.get("nativeStreamModes") == ["debug"]
    context_options = _context_options(agent, thread_state)
    # Live task status (the host asked for `taskStatus`): the SDK's own `tasks` parts, as bounded `task` frames.
    task_status = (_TaskStatus(_drawn_group_ids(agent, functional), thread_state["contentLane"])
                   if thread_state.get("taskStatus") is True else None)
    status_modes = ["tasks"] if task_status is not None and "tasks" not in stream_modes else []
    directory = Path(thread_state["dataDir"])
    if not directory.is_absolute() or not directory.is_dir():
        raise ValueError("Invalid adapter state directory")
    database = directory / "checkpoints.sqlite3"
    if database.is_symlink():
        raise ValueError("Invalid adapter checkpoint file")
    thread_id = config["configurable"]["thread_id"]
    # A refused interrupt stays refused: the thread's checkpoint at refusal, so no later resume completes it.
    refusal = directory / "interrupt-refused.json"
    # Bind static continuation to the exact persisted checkpoint, including after END.
    static_pause = directory / "static-interrupt.json"
    replay_pause = directory / "replay-interrupt.json"
    # One plain run continues the edited head, including after a child restart.
    state_edit = directory / "state-edit.json"
    state_edit_intent = directory / "state-edit-intent.json"
    if any(path.is_symlink() for path in (refusal, static_pause, replay_pause, state_edit, state_edit_intent)):
        raise ValueError("Invalid adapter interrupt state file")
    # SDK copy reconstructs a reserved channel; isolate the mapping, not live SDK channel objects.
    result, edit_frame = None, None
    keep = {"paused": False}
    async with (_checkpointer(database, thread_state) as saver,
                _stateless_checkpoints(saver, thread_state, keep),
                _execution_store(agent, thread_state) as store, _execution_cache(agent, thread_state) as cache):
        # Per-run breakpoints join the compiled ones for this run only; a pause is then the same static pause.
        breakpoints = {name: "*" if "*" in (getattr(agent, name), value) else [*getattr(agent, name), *(
            node for node in value if node not in getattr(agent, name) and node in agent.nodes)]
            for name, value in run_breakpoints.items()}
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels), "store": store, **cache, **breakpoints})
        # Capture the start/cancel handshake before SDK execution. Bridge rollback
        # restores the run-local capture, including its continuation markers.
        paused = json.loads(static_pause.read_text()) if static_pause.is_file() else None
        capture = (lambda identity: on_start(identity, static_interrupt=paused)) if on_start is not None else None
        await _run_checkpoint(saver, config, capture)
        if resume is None and not functional:
            saved = await saver.aget_tuple({"configurable": {**config["configurable"], "checkpoint_ns": ""}})
            if saved is not None:
                checkpoint = [thread_id, saved.config["configurable"]["checkpoint_id"]]
                marked = _state_edit_marker(state_edit)
                # A durable BEFORE-update intent recovers a lost publication, but
                # only at that base's immediate update child, never any SDK update.
                if (marked == checkpoint or (_state_edit_head(saved, thread_id, _state_edit_intent(state_edit_intent))
                                             and marked != [*checkpoint, "consumed"])):
                    input = None  # Continue the edit once, without reinjecting request state.
        previous_head = None
        if resume is not None:
            snapshot = await graph.aget_state(config, subgraphs=True)
            head_snapshot = snapshot
            previous_head = snapshot.config["configurable"].get("checkpoint_id")
            _PROOF_DEADLINE.set(None)  # One time budget per request: the first proof of this request starts it.
            replay_config = None
            replayed = json.loads(replay_pause.read_text()) if replay_pause.is_file() else None
            if (not functional and isinstance(replayed, list) and len(replayed) == 3
                    and replayed[0] == thread_id and replayed[2] == previous_head
                    and isinstance(replayed[1], str) and replayed[1]):
                replay_config = {**config, "configurable": {**config["configurable"], "checkpoint_id": replayed[1]}}
                snapshot = await graph.aget_state(replay_config, subgraphs=True)
            fields = resume.get("__omega_command__") if isinstance(resume, dict) else None
            # Maps are always resumes, even with updates and no pending IDs.
            # Selector-free updates at a dynamic pause retain Command(update).
            edit = continuing_edit or (isinstance(fields, dict) and "update" in fields
                    and not {"resume", "resume_map", "goto"}.intersection(fields)
                    and (not any(task.interrupts for task in snapshot.tasks)
                         or "as_node" in fields or "checkpoint_id" in fields or "checkpoint_ns" in fields))
            if edit:
                # A replay marker selects an interrupt, never the base of an edit.
                # Only the edit envelope's checkpoint_id can select a historical fork.
                snapshot = head_snapshot
                resumed_tasks = ()
            else:
                _PROOF_UNDECIDED.set(False)
                if replay_config is not None:
                    config = replay_config
                if "checkpoint_id" in config["configurable"]:
                    # Historical replay checkpoints can retain the original branch's
                    # completion writes. Keep replay's single-origin proof rather
                    # than filtering its new pause as a completed parallel sibling.
                    resumed_tasks = await _replay_interrupt_tasks(graph, snapshot, saver, allow_runtime=True)
                elif functional:
                    resumed_tasks = await _functional_interrupt_tasks(snapshot, saver, agent)
                else:
                    resumed_tasks = await _interrupt_tasks(graph, snapshot, saver, allow_runtime=True)
            refused = json.loads(refusal.read_text()) if refusal.is_file() else None
            checkpoint = [thread_id, snapshot.config["configurable"].get("checkpoint_id")]
            if refused == checkpoint and not continuing_edit:
                result = {"kind": "error", "message": "This LangGraph interrupt was refused", "code": "unsupported_interrupt"}
            elif not edit and not resumed_tasks and _PROOF_UNDECIDED.get():
                # The proof ran out of time: neither admitted nor refused, so no marker is published and the same resume can be sent again.
                result = {"kind": "error", "message": _PAUSE_PROOF_TIMEOUT_MESSAGE, "code": "pause_proof_timeout"}
            elif (edit and not fields.get("checkpoint_ns") and any(task.interrupts for task in head_snapshot.tasks)
                  and not (_PROOF_UNDECIDED.set(False), await _interrupt_tasks(graph, head_snapshot, saver, allow_runtime=True))[1]):
                # Selecting an earlier idle checkpoint must not bypass a current
                # runtime/unproven pause's no-edit policy. Leave its answer usable. A proof that ran out of time decided nothing:
                # it answers pause_proof_timeout, as the namespace edit and the resume do, and the same request can be sent again.
                if _PROOF_UNDECIDED.get():
                    result = {"kind": "error", "message": _PAUSE_PROOF_TIMEOUT_MESSAGE, "code": "pause_proof_timeout"}
                else:
                    result = {"kind": "error", "message": "State edits at this LangGraph pause are unsupported",
                              "code": "unsupported_interrupt"}
            elif edit:
                from langgraph.errors import InvalidUpdateError

                _PROOF_UNDECIDED.set(False)
                try:
                    edited = await _edit_state(agent, graph, saver, config, resume, refused, state_edit_intent, replay_config is not None)
                except (TypeError, ValueError, InvalidUpdateError) as error:
                    if isinstance(error, _PauseProofUndecided):
                        result = {"kind": "error", "message": _PAUSE_PROOF_TIMEOUT_MESSAGE, "code": "pause_proof_timeout"}
                    elif isinstance(error, _UnknownStateNode):
                        result = {"kind": "error", "message": "Unknown LangGraph state edit node", "code": "unknown_state_node"}
                    else:
                        result = {"kind": "error",
                                  "message": str(error) if isinstance(error, _PublicValueError)
                                  else "Invalid LangGraph state update, node or checkpoint",
                                  "code": "invalid_state_update"}
                else:
                    if edited is None:
                        result = {"kind": "error", "message": "This LangGraph interrupt was refused",
                                  "code": "unsupported_interrupt"}
                    else:
                        identity = edited.config["configurable"]["checkpoint_id"]
                        if not fields.get("checkpoint_ns"):  # A subgraph edit leaves the root head, and its markers, alone.
                            state_edit.write_text(json.dumps([thread_id, identity]))
                            _remove_marker(static_pause)  # The old static checkpoint is no longer the head.
                            replay_pause.unlink(missing_ok=True)  # The old replay anchor cannot select the new edit.
                        if thread_state.get("checkpointIdentity") is True:
                            edit_frame = {"kind": "checkpoint", "checkpointId": identity, "next": list(edited.next)}
                        if continuing_edit:
                            # Continue EXACTLY the SDK's returned fork, not the old
                            # head or a new input run. Preserve per-request settings.
                            config = {**config, "configurable": {**config["configurable"],
                                                                 **edited.config["configurable"]}}
                            input = None
                            if on_state_edit is not None:
                                on_state_edit()  # Host rollback now distinguishes continuation failures.
                        else:
                            result = {"kind": "final", "output": _json_state(edited.values)}
            elif resumed_tasks or (isinstance(fields, dict) and "resume_map" in fields):
                # ID maps must validate even at static/completed checkpoints: no
                # pending IDs means refusal, never an ordinary static continuation.
                try:
                    input = _resume_command(agent, resume, {pause.id for task in resumed_tasks for pause in task.interrupts},
                                            wire_shapes=True)
                except (TypeError, ValueError) as error:
                    repeated = str(error).startswith("A LangGraph channel without a reducer takes one value per step")
                    result = {"kind": "error", "code": "invalid_resume_command",
                              "message": str(error) if repeated else "Invalid LangGraph resume command, state update keys or goto targets"}
            elif any(task.interrupts for task in snapshot.tasks):
                _publish_marker(refusal, checkpoint)
                result = {"kind": "error", "message": "LangGraph interrupt origin is unproven or involves non-root simultaneous interrupts", "code": "unsupported_interrupt"}
            elif not functional and isinstance(paused, list) and len(paused) in (3, 4) and paused[:2] == checkpoint:
                # The marker names the leaf pause it described: it continues only that pause, and is spent at once. A marker
                # without a leaf was written when only root pauses were reported, so it describes the root pause.
                _remove_marker(static_pause)
                described = paused[3] if len(paused) == 4 else _root_leaf(snapshot)
                if described != await _pause_leaf(graph, snapshot, saver):
                    _publish_marker(refusal, checkpoint)
                    result = {"kind": "error", "message": "The LangGraph static pause no longer matches the thread's pause", "code": "unsupported_interrupt"}
                else:
                    input = None  # Static breakpoints continue the SDK checkpoint, not Command(resume=...).
            else:
                result = {"kind": "error", "message": "No pending LangGraph interrupt", "code": "unsupported_resume"}
        if (result is not None and result["kind"] == "error" and result.get("code") in ("pause_proof_timeout", "invalid_resume_command")
                and thread_state["threadId"] is not None and (directory / _KEPT_PAUSE).is_file()):
            # Nothing ran and nothing was written, so a kept stateless pause is still the thread's pause: the same request can be sent again.
            keep["paused"] = True
        if result is None:
            _PROOF_DEADLINE.set(None)  # The request's budget covers its pre-run proofs; a pause decided after the graph ran starts its own.
            if resume is None:
                replay_pause.unlink(missing_ok=True)
            # Sync identity streams immediately; other modes confirm persistence after SDK settlement.
            identity = ["checkpoints"] if thread_state.get("checkpointIdentity") is True else []
            # One SDK `debug` stream feeds the native frame and, when asked for, the legacy graph_debug update.
            requested_modes = stream_modes
            sdk_modes = [*stream_modes, "debug"] if native_debug and "debug" not in stream_modes else stream_modes
            pending_checkpoints = []
            edited_identity = edit_frame["checkpointId"] if continuing_edit and edit_frame is not None else None
            if edit_frame is not None:
                yield edit_frame  # Publish the committed edit before executing its frontier.
                edit_frame = None
            if "events" in sdk_modes:
                events = _native_events(graph, input, config, thread_state["contentLane"],
                                        stream_mode=["messages", "updates", "values", "custom", *identity,
                                                     *(mode for mode in sdk_modes if mode != "events"), *status_modes],
                                        durability=durability, subgraphs=True, **context_options)
            else:
                events = graph.astream(input, config=config,
                                       stream_mode=["messages", "updates", "values", "custom", *identity, *sdk_modes, *status_modes],
                                       version="v1", durability=durability, subgraphs=True, **context_options)
            have_values, streamed_text, output = False, False, None
            updated = set()
            interrupted = False
            settled = False
            try:
                async for namespace, mode, value in events:
                    if mode == "events":
                        yield value
                        continue
                    if task_status is not None:
                        if mode == "updates":
                            for frame in task_status.update(namespace, value):
                                yield frame
                        elif mode == "tasks":
                            for frame in task_status.task(namespace, value):
                                yield frame
                            if status_modes:
                                continue  # Internal only: the caller did not ask for the `tasks` stream.
                    if native_debug and mode == "debug":
                        # A part of an undeclared (runtime) graph stays unpublished, as its messages do.
                        if not namespace or _declared_message_namespace(graph, namespace):
                            native = _debug_native_frame(namespace, value, native_content)
                            if native is not None:
                                yield native
                        if "debug" not in requested_modes:
                            continue  # The mode exists only because native debug added it: never a legacy graph_debug.
                    if mode in ("debug", "tasks"):
                        if mode == "debug":
                            # The caller's own `debug` stream: the SAME mask as the native frames, never the raw part.
                            value = _masked_debug_part(value)
                            if value is None:
                                continue
                        payload = _json_state(value)
                        if not native_content:
                            # Metadata-only lane: the same content-free shape as the native frames, never the SDK's payload.
                            payload = (_shape_debug_part(value) if mode == "debug" else
                                       {"id": _shape_id(payload.get("id")), "name": _shape_name(payload.get("name")),
                                        "status": "error" if payload.get("error") else "ok"} if isinstance(payload, dict) else None)
                        yield {"kind": "update", "node": _update_node(namespace, "graph"), "data": {
                            "event": "graph_debug" if mode == "debug" else "graph_task", "payload": payload}}
                        continue
                    if native_streams and mode in ("values", "updates", "messages", "custom") and (
                            native_content or not namespace or _declared_message_namespace(graph, namespace)):
                        # Content lane: every namespace the SDK streams, declared or built inside a node call, as the SDK
                        # emitted it. Metadata-only lane: content-free shape, for the root and declared namespaces only.
                        native = (_native_frame if native_content else _content_free_frame)(mode, namespace, value)
                        if mode == "messages":
                            if _text(value[0]):
                                streamed_text = True  # As below: streamed text suppresses the root-state fallback.
                            yield native
                            continue
                        if mode == "custom":
                            json_value(value)
                            yield native
                            continue
                        yield native
                    if mode == "custom":
                        yield {"kind": "custom", "name": "langgraph", "data": json_value(value)}
                        continue
                    if (isinstance(value, dict) and "__interrupt__" in value
                            and (not functional or (mode == "updates"
                                 and isinstance(value["__interrupt__"], (tuple, list))
                                 and all(isinstance(pause, Interrupt) for pause in value["__interrupt__"])))):
                        interrupted = True
                        # Drain the SDK stream so interrupt writes settle before reading/publishing.
                        continue
                    if mode == "messages" and thread_state["contentLane"]:
                        text = _text(value[0])
                        if text:
                            streamed_text = True  # Published text (any child, with its namespace) suppresses the root fallback.
                            yield {"kind": "message", "text": text,
                                   **({"namespace": list(namespace)} if namespace else {})}
                    elif mode == "updates" and isinstance(value, dict):
                        # On resume the SDK re-emits already-written task updates with a
                        # "__metadata__" key (cached=True); it is not a node, so no frame.
                        nodes = [node for node in value if node != "__metadata__"]
                        if not namespace:
                            updated.update(nodes)
                        for node in nodes:
                            node_id = _update_node(namespace, node)
                            data = {"event": "graph_update"}
                            if continuing_edit and thread_state["contentLane"]:
                                # Actual node writes, never a full state synthesized
                                # for editing (which would reapply unchanged reducers).
                                data["output"] = _json_state(value[node])
                            yield {"kind": "update", "node": node_id, "data": data}
                    elif mode == "values" and not namespace:
                        output, have_values = value, True
                    elif mode == "checkpoints" and not namespace and value["config"]["configurable"].get("checkpoint_ns", "") == "":
                        # The SDK's own next node names, verbatim: the checkpoint is recorded as the SDK has it.
                        frame = {"kind": "checkpoint", "checkpointId": value["config"]["configurable"]["checkpoint_id"],
                                 "next": list(value["next"])}
                        if frame["checkpointId"] == edited_identity:
                            continue  # The SDK may re-emit its starting edit checkpoint.
                        if durability == "sync":
                            yield frame
                        else:
                            pending_checkpoints.append((value["config"], frame))
                for checkpoint_config, frame in pending_checkpoints:
                    saved = await saver.aget_tuple(checkpoint_config)
                    if saved is not None and saved.config["configurable"]["checkpoint_id"] == frame["checkpointId"]:
                        yield frame
                await _settle_state_edit(state_edit, saver, config)  # Only after the SDK stream has settled.
                settled = True
                if (interrupted and thread_state["threadId"] is None
                        and sum(1 for _, run_directory, _ in _kept_pauses(thread_state) if run_directory != directory)
                        >= STATELESS_PAUSE_CAP):
                    # Past the cap a pause is answered as cancelled, never evicting a kept one.
                    result = {"kind": "error", "code": "stateless_pause_cap",
                              "message": "Too many kept stateless pauses; this run was cancelled"}
                elif interrupted:
                    # The marker describes the pause just reported and nothing else: it is dropped before any read that
                    # decides the new pause, so a failure or another outcome never leaves one for an older pause.
                    _remove_marker(static_pause)
                    historical = "checkpoint_id" in config["configurable"] and not continuing_edit
                    if historical:
                        # Keep row 12's historical replay/resume origin selection.
                        state, head = await _interrupt_snapshot(graph, config, previous_head)
                    else:
                        state = await graph.aget_state(_config(thread_state), subgraphs=True)
                        head = state.config["configurable"].get("checkpoint_id")
                    _save_replay_pause(replay_pause, thread_id, state, head)
                    if historical:
                        # Replay keeps its restriction; a fresh edit's checkpoint
                        # selector does not make its new root suspensions replay.
                        pending = await _replay_interrupt_tasks(graph, state, saver, allow_runtime=True)
                    elif functional:
                        pending = await _functional_interrupt_tasks(state, saver, agent)
                    else:
                        pending = await _interrupt_tasks(graph, state, saver, allow_runtime=True)
                    breakpoint = None if functional else await _static_breakpoint(graph, state, updated, saver)
                    # Independently validate each suspension, including declared subgraphs.
                    if pending:
                        _remove_marker(static_pause)
                        result = _interrupt_frame([pause for task in pending for pause in task.interrupts], thread_state)
                    elif breakpoint is not None:
                        leaf = await _pause_leaf(graph, state, saver)
                        _publish_marker(static_pause, [thread_id, state.config["configurable"].get("checkpoint_id"), dict(breakpoint), leaf])
                        result = {"kind": "interrupt", "value": dict(breakpoint),
                                  **({"pause": "breakpoint", **_pause_path_fields(breakpoint, leaf)}
                                     if thread_state.get("pauseMarker") is True else {})}
                    else:
                        _publish_marker(refusal, [thread_id, state.config["configurable"].get("checkpoint_id")])
                        result = {"kind": "error", "message": "LangGraph interrupt origin is unproven or involves non-root simultaneous interrupts", "code": "unsupported_interrupt"}
                if thread_state["threadId"] is None and result is not None and result["kind"] == "interrupt":
                    import time
                    keep["paused"] = True
                    (directory / _KEPT_PAUSE).write_text(json.dumps({"runId": thread_state["runId"], "createdAt": time.time(),
                                                                      **({"entryId": thread_state["entryId"]} if isinstance(thread_state.get("entryId"), str) else {})}))
                    result = {**result, "kept": "paused"}
                elif (thread_state["threadId"] is not None and result is not None and result["kind"] == "interrupt"
                        and (directory / _KEPT_PAUSE).is_file()):
                    keep["paused"] = True  # Answered into a new pause: kept again, with the original 7-day clock.
                    result = {**result, "kept": "paused"}
                if result is None:
                    if not have_values:
                        raise RuntimeError("Graph ended without a state value")
                    if not streamed_text and thread_state["contentLane"] and isinstance(output, dict):
                        messages = output.get("messages")
                        if isinstance(messages, list) and messages and getattr(messages[-1], "type", None) == "ai":
                            text = _text(messages[-1])
                            if text:
                                yield {"kind": "message", "text": text}
                    result = {"kind": "final", "output": _json_state(output)}
                    _remove_marker(static_pause)
                    replay_pause.unlink(missing_ok=True)
            except GraphRecursionError as error:
                result = _recursion_failure(error)
            except ModuleNotFoundError:
                raise
            except Exception as error:
                edit_frame = None
                # Values the caller sent (input, resume, context, configurable) and deployed variables' values can
                # come back inside an error's text, so they are redacted from both the log line and the error frame
                # (the declared-variable list never reaches this child, so every environment value is masked by value).
                detail = _format_langgraph_error(error, _caller_strings(
                    input, resume, thread_state.get("context"), thread_state.get("configurable")))
                try:
                    sys.stderr.write(f"omega-bridge: langgraph run failed: {detail}\n")
                    sys.stderr.flush()
                except Exception:
                    pass
                if _is_model_call_exception(error):
                    frame_msg = f"Adapter execution failed ({type(error).__name__})"
                else:
                    frame_msg = f"Adapter execution failed: {detail}"
                    if len(frame_msg) > 300:
                        frame_msg = frame_msg[:297] + "..."
                result = {"kind": "error", "message": frame_msg, "code": "adapter_failed"}
            finally:
                try:
                    await events.aclose()
                finally:
                    if not settled:
                        await _settle_state_edit(state_edit, saver, config, completed=False)
    # Frozen P3 publishes terminal before closing our generator: finish owned cleanup first.
    if edit_frame is not None:
        yield edit_frame
    yield result


run = _per_run_factory(run)


def _native_versions_supported():
    """Tested langgraph, checkpoint and checkpoint-sqlite releases, and the saver layout the bridge reads."""
    from . import _langgraph_versions
    from ._langgraph_thread_copy import saver_schema_matches

    return _langgraph_versions.graph_supported() and saver_schema_matches()


def _forget_version_range():
    from ._langgraph_thread_copy import forget_saver_schema

    forget_saver_schema()


async def forget(agent, thread_id, directory):
    """Erase the thread's own long-term items: namespaces rooted at the thread ID (S5).

    The project Store is shared, so only rows whose namespace starts with this thread's ID go; every
    other namespace stays. Runs before the thread directory is removed. Never creates a Store.
    """
    import sqlite3

    target = persistence.active_target()
    if target is not None:
        from omega_bridge.store_scope import entry_label

        await persistence.forget_store_namespaces(target, persistence.active_deployment(), entry_label("project"), thread_id)
        return None
    leaf = Path(directory)
    root = leaf.parents[3]  # <data root>/adapters/<entry hash>/threads/<thread hash>
    database = root / "store" / "store.sqlite3"
    if not database.is_file() or database.is_symlink() or database.parent.is_symlink():
        return None

    def erase():
        escaped = thread_id.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        where = "prefix = ? OR prefix LIKE ? ESCAPE '\\'"
        params = (thread_id, escaped + ".%")
        connection = sqlite3.connect(database, timeout=5)
        try:
            tables = {name for (name,) in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            with connection:
                if "store_vectors" in tables:
                    connection.execute("DELETE FROM store_vectors WHERE " + where, params)
                connection.execute("DELETE FROM store WHERE " + where, params)
        finally:
            connection.close()

    await asyncio.to_thread(erase)
    return None


def supports_thread_copy(agent: object) -> bool:
    """Local storage capability only; not a bridge/Studio feature advertisement."""
    try:
        from langgraph.graph.state import CompiledStateGraph
        return ((isinstance(agent, CompiledStateGraph) or _is_functional(agent)) and _bridge_owns_state(agent)
                and _native_versions_supported())
    except ImportError:
        return False


def _drive(coroutine):
    """Run a coroutine that never truly suspends (the synchronous proof shim) without an event loop."""
    try:
        coroutine.send(None)
    except StopIteration as done:
        return done.value
    coroutine.close()
    raise RuntimeError("The synchronous proof suspended")


class _SyncProofSaver:
    """Async-shaped, read-only view of a synchronous SqliteSaver for _runtime_pause_origin."""

    def __init__(self, saver):
        self._saver = saver
        self.conn = self

    async def aget_tuple(self, config):
        return self._saver.get_tuple(config)

    def execute(self, sql, parameters=()):
        return _SyncRows(self._saver.conn.execute(sql, parameters))


class _SyncRows:
    def __init__(self, cursor):
        self._cursor = cursor

    def __await__(self):
        # Postgres callers `await saver.conn.execute(...)` and then iterate; the cursor is already open.
        async def opened():
            return self
        return opened().__await__()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        self._cursor.close()

    async def fetchall(self):
        return self._cursor.fetchall()

    def __aiter__(self):
        return self._rows()

    async def _rows(self):
        for row in self._cursor:
            yield row


def _copy_pause_allowed(agent, connection, thread_id):
    """Legacy root/declared policy, inspected on the copy helper's STAGED bytes."""
    import sqlite3
    from omega_bridge import checkpointer_serde
    if persistence.active_target() is not None:
        # Postgres: `connection` is the copy transaction's sync connection; the saver never runs setup().
        from langgraph.checkpoint.postgres import PostgresSaver

        saver = PostgresSaver(connection, serde=checkpointer_serde.serde())
    else:
        from langgraph.checkpoint.sqlite import SqliteSaver

        class ReadOnlySaver(SqliteSaver):
            def setup(self):
                # The copy helper already validated the staged schema. No PRAGMAs.
                pass

        saver = ReadOnlySaver(connection, serde=checkpointer_serde.serde())
    graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
    snapshot = graph.get_state({"configurable": {"thread_id": thread_id}}, subgraphs=True)
    if _is_functional(agent):
        # Idle threads only: a functional pause has no declared child to prove.
        saved = saver.get_tuple(snapshot.config)
        return (_checkpoint_matches(saved, snapshot.config["configurable"], "")
                and not _active_interrupt_tasks(snapshot, saved)
                and not any(channel == "__interrupt__" for _, channel, _ in saved.pending_writes or ()))
    namespace, propagated, ancestors = "", None, {}
    for _ in range(64):
        saved = saver.get_tuple(snapshot.config)
        if not _checkpoint_matches(saved, snapshot.config["configurable"], namespace):
            return False
        pending = _active_interrupt_tasks(snapshot, saved)
        if not pending:
            completed = {owner for owner, channel, _ in saved.pending_writes or ()
                         if channel not in ("__error__", "__interrupt__", "__resume__")}
            # An orphan foreign-writer pause is not a completed thread; likewise,
            # a declared child cannot silently lose its parent's propagated pause.
            return (propagated is None and not any(
                channel == "__interrupt__" and owner not in completed
                for owner, channel, _ in saved.pending_writes or ()))
        if propagated is not None and (len(pending) != 1 or len(pending[0].interrupts) != 1
                                       or not _same_pause(pending[0].interrupts[0], propagated)):
            return False
        if all(_root_interrupt_task(snapshot._replace(tasks=(task,)), saved, namespace) is not None
               for task in pending):
            return len(pending) == 1 or not namespace
        if len(pending) > 1 and not namespace and propagated is None:
            # Mixed root / declared / runtime pauses: the live path's own per-task proof (all or none).
            proven = _drive(_interrupt_tasks(graph, snapshot, _SyncProofSaver(saver), allow_runtime=True))
            return len(proven) == len(pending)
        if len(pending) != 1 or len(pending[0].interrupts) != 1:
            return False
        task = pending[0]
        child = dict(graph.get_subgraphs()).get(task.name)
        nested = task.state
        if child is None:
            # A runtime-created subgraph pause: the SAME strict proof as the live run, read-only
            # over the staged bytes through a synchronous mirror of the SQL it issues.
            try:
                return bool(_drive(_runtime_pause_origin(_SyncProofSaver(saver), saved, task, snapshot, ancestors)))
            except (sqlite3.Error, *_postgres_errors(), AttributeError, KeyError, TypeError, ValueError):
                return False
        child_namespace = _declared_child_namespace(task, saved, nested, namespace)
        if child_namespace is None:
            return False
        ancestors = {**ancestors, namespace: saved.config["configurable"]["checkpoint_id"]}
        namespace, propagated = child_namespace, task.interrupts[0]
        graph, snapshot = child, nested
    return False


def _postgres_errors():
    if persistence.active_target() is None:
        return ()
    from psycopg import Error

    return (Error,)


def copy_thread(agent, *, source_thread_id: str, target_thread_id: str,
                source_data_dir: str, target_data_dir: str, entry_id: str | None = None,
                checkpoint_id: str | None = None) -> None:
    """Caller must reserve both idle threads and their private directories until return."""
    import sqlite3
    from ._langgraph_thread_copy import copy_thread as copy

    if not supports_thread_copy(agent):
        raise ValueError("Native thread copy is unsupported for this graph/backend")

    def validate_pause(connection, thread_id=None):
        try:
            from omega_bridge import saver_scope

            # Under Postgres the staged rows (and so the pause proof) are keyed by the entry-scoped id.
            stored = thread_id or (source_thread_id if persistence.active_target() is None
                                   else saver_scope.scoped_thread_id(entry_id, source_thread_id))
            allowed = _copy_pause_allowed(agent, connection, stored)
        except (sqlite3.Error, AttributeError, KeyError, TypeError, ValueError, *_postgres_errors()):
            allowed = False
        if not allowed:
            raise ValueError("Copy of an unproven or runtime-child pause is unsupported")

    copy(source_thread_id=source_thread_id, target_thread_id=target_thread_id,
         source_data_dir=source_data_dir, target_data_dir=target_data_dir, validate_pause=validate_pause, entry_id=entry_id,
         checkpoint_id=checkpoint_id)


def supports_native_replay(agent: object) -> bool:
    """Adapter-local capability; no bridge or Studio advertisement."""
    return supports_thread_copy(agent)


def supports_state_edit_continue(agent: object) -> bool:
    """The update/stream contract is proven only on these SDK/backend versions."""
    try:
        return supports_native_replay(agent) and _native_versions_supported()
    except ImportError:
        return False


def _native_store(agent, thread_state, *, allow_subgraphs=False, replay=False):
    if not supports_native_replay(agent):
        raise ValueError("Native replay is unsupported for this graph/backend")
    if thread_state.get("resume") is not None:
        raise ValueError("LangGraph resume is unsupported")
    namespace = thread_state.get("checkpoint_ns", "")
    if not (valid_replay_namespace if replay else valid_checkpoint_namespace)(namespace):
        raise ValueError("Invalid checkpoint namespace")
    if namespace:
        if not allow_subgraphs:
            raise ValueError("Nested checkpoint namespaces are unsupported")
        # A segment is a declared child OR a runtime-created subgraph. Runtime namespaces are
        # accepted only for read-only history, and only when native_history finds this thread's
        # own persisted checkpoint in exactly that namespace (never an unknown/foreign one).
    directory = Path(thread_state["dataDir"])
    if not directory.is_absolute() or not directory.is_dir():
        raise ValueError("Invalid adapter state directory")
    database = directory / "checkpoints.sqlite3"
    if database.is_symlink():
        raise ValueError("Invalid adapter checkpoint file")
    return database, _config(thread_state)


def _native_snapshot(snapshot, namespace="", anchors=False):
    config = snapshot.config.get("configurable", {})
    checkpoint_id = config.get("checkpoint_id")
    if not isinstance(checkpoint_id, str) or not checkpoint_id or config.get("checkpoint_ns") != namespace:
        raise ValueError("Expected an SDK checkpoint ID in the requested namespace")
    parent_id = None
    if snapshot.parent_config is not None:
        parent = snapshot.parent_config.get("configurable", {})
        parent_id = parent.get("checkpoint_id")
        if not isinstance(parent_id, str) or not parent_id or parent.get("checkpoint_ns") != namespace:
            raise ValueError("Expected an SDK parent checkpoint ID in the requested namespace")
    item = {"checkpoint_id": checkpoint_id, "parent_checkpoint_id": parent_id,
            "checkpoint_ns": namespace, "next": snapshot.next, "values": snapshot.values}
    if anchors:
        # The ROOT checkpoint this subgraph ran from (LangGraph's own `parents[""]`), so a reader can list a root
        # checkpoint's subgraph checkpoints without inferring from time; and when it was written.
        root = (snapshot.metadata or {}).get("parents", {}).get("")
        if not isinstance(root, str) or not root or not isinstance(snapshot.created_at, str) or not snapshot.created_at:
            raise ValueError("Expected an SDK root checkpoint anchor on a subgraph checkpoint")
        item.update(root_checkpoint_id=root, created_at=snapshot.created_at)
    return _json_state(item)


@_per_call_factory("threads.read")
async def native_history(agent, thread_state, *, limit):
    """Read SDK snapshots in the same scoped database used by run."""
    if type(limit) is not int or limit <= 0:
        raise ValueError("Expected a positive checkpoint history limit")
    database, config = _native_store(agent, thread_state, allow_subgraphs=True)
    namespace = thread_state.get("checkpoint_ns", "")
    if not _checkpoints_exist(database):
        if namespace:
            raise ValueError("Checkpoint namespace not found in this thread")
        return []

    config["configurable"]["checkpoint_ns"] = namespace
    async with _checkpointer(database, thread_state) as saver:
        if namespace:
            checkpoint = await saver.aget_tuple(config)
            if (checkpoint is None or checkpoint.config["configurable"].get("checkpoint_ns") != namespace
                    or checkpoint.config["configurable"].get("thread_id") != config["configurable"]["thread_id"]):
                raise ValueError("Checkpoint namespace not found in this thread")
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        snapshots = graph.aget_state_history(config, limit=limit)
        try:
            anchors = thread_state.get("anchors") is True
            return [_native_snapshot(snapshot, namespace, anchors) async for snapshot in snapshots]
        finally:
            await snapshots.aclose()


def _subgraph_snapshots(snapshot, depth):
    """Each declared child snapshot of a parent snapshot's tasks, as native get_state(subgraphs=True) nests them.

    A child carries its own tasks (with their interrupts), interrupts, metadata and creation time, shaped as the root ThreadState row
    shapes them; metadata keeps only omega_bridge.metadata_policy's closed allowlist."""
    from omega_bridge.metadata_policy import allowed_metadata

    found = []
    for task in snapshot.tasks:
        nested = task.state
        if nested is None or not hasattr(nested, "tasks"):
            continue  # A graph created inside the node call has no declared snapshot.
        namespace = nested.config.get("configurable", {}).get("checkpoint_ns", "")
        checkpoint_id = nested.config.get("configurable", {}).get("checkpoint_id")
        if not isinstance(checkpoint_id, str) or not checkpoint_id or namespace.rpartition("|")[2] != f"{task.name}:{task.id}":
            raise ValueError("Expected an SDK checkpoint ID in the child namespace")
        parent = (nested.parent_config or {}).get("configurable", {}).get("checkpoint_id")
        deeper = _subgraph_snapshots(nested, depth - 1) if depth > 1 else []
        found.append({"node": task.name, "namespace": namespace, "checkpoint_id": checkpoint_id,
                      "parent_checkpoint_id": parent if isinstance(parent, str) and parent else None,
                      "next": list(nested.next), "values": nested.values,
                      "tasks": _sdk_tasks(nested), "interrupts": _sdk_interrupts(nested.interrupts),
                      "metadata": allowed_metadata(nested.metadata), "created_at": nested.created_at, "subgraphs": deeper,
                      "cut": depth <= 1 and any(item.state is not None and hasattr(item.state, "tasks") for item in nested.tasks)})
    return found


async def native_subgraph_state(agent, thread_state, *, checkpoint_id, depth):
    """The declared child states of one ROOT checkpoint: native get_state(subgraphs=True).tasks[].state, nested to depth."""
    if (not isinstance(checkpoint_id, str) or not checkpoint_id or type(depth) is not int or not 1 <= depth <= 8
            or thread_state.get("checkpoint_ns", "")):
        raise ValueError("Expected a root checkpoint ID and a positive depth")
    database, config = _native_store(agent, thread_state)
    if not _checkpoints_exist(database):
        raise ValueError("Checkpoint not found in this thread")
    config["configurable"].update({"checkpoint_ns": "", "checkpoint_id": checkpoint_id})
    async with _checkpointer(database, thread_state) as saver:
        stored = await saver.aget_tuple(config)
        if (stored is None or stored.config["configurable"].get("checkpoint_id") != checkpoint_id
                or stored.config["configurable"].get("checkpoint_ns") != ""):
            raise ValueError("Checkpoint not found in this thread")
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        snapshot = await graph.aget_state(config, subgraphs=True)
        return _json_state(_subgraph_snapshots(snapshot, depth))


PENDING_INTERRUPTS_MAX = 64


def _task_interrupt_ids(snapshot, found):
    """Interrupt ids of one snapshot's tasks, then of each task's nested subgraph snapshot (get_state(subgraphs=True))."""
    for task in snapshot.tasks:
        for interrupt in task.interrupts:
            if not isinstance(interrupt.id, str):
                raise ValueError("Expected string interrupt ids")
            found.add(interrupt.id)
        state = getattr(task, "state", None)
        if state is not None and not isinstance(state, dict):
            _task_interrupt_ids(state, found)


async def native_pending_interrupts(agent, thread_state):
    """Ids only: the interrupt ids pending at the thread's native HEAD, root and subgraph tasks, sorted and deduped."""
    database, config = _native_store(agent, thread_state)
    if not _checkpoints_exist(database):
        return {"checkpoint_id": None, "interrupts": []}
    async with _checkpointer(database, thread_state) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        snapshot = await graph.aget_state(config, subgraphs=True)
        checkpoint_id = snapshot.config.get("configurable", {}).get("checkpoint_id") if snapshot.config else None
        if not isinstance(checkpoint_id, str) or not checkpoint_id:
            return {"checkpoint_id": None, "interrupts": []}
        found = set()
        _task_interrupt_ids(snapshot, found)
        if len(found) > PENDING_INTERRUPTS_MAX:
            raise ValueError("Too many pending interrupts")
        return {"checkpoint_id": checkpoint_id, "interrupts": [{"id": value} for value in sorted(found)]}


def _sdk_interrupts(items):
    return [{"value": item.value, "id": item.id} for item in items]


def _sdk_task_checkpoint(state):
    """A subgraph task's own checkpoint config (its namespace, and its id once it has one); None without one."""
    # A root snapshot's task holds the child's config; with get_state(subgraphs=True) it holds the child's StateSnapshot, whose config is the same.
    config = state if isinstance(state, dict) else getattr(state, "config", None)
    if not (isinstance(config, dict) and "configurable" in config):
        return None
    configurable = config.get("configurable", {})
    return {"thread_id": configurable.get("thread_id"), "checkpoint_ns": configurable.get("checkpoint_ns", ""),
            "checkpoint_id": configurable.get("checkpoint_id"), "checkpoint_map": configurable.get("checkpoint_map")}


def _sdk_tasks(snapshot):
    """One snapshot's tasks as langgraph_sdk ThreadState rows carry them: no nested state, only the child's checkpoint config."""
    return [{"id": task.id, "name": task.name, "path": list(task.path),
             "error": None if task.error is None else str(task.error), "interrupts": _sdk_interrupts(task.interrupts),
             "checkpoint": _sdk_task_checkpoint(task.state), "state": None, "result": task.result}
            for task in snapshot.tasks]


def _native_thread_state(snapshot):
    """One root StateSnapshot as a langgraph_sdk ThreadState row (snake_case JSON).

    Metadata keeps only omega_bridge.metadata_policy's closed allowlist. Root
    tasks carry their subgraph's checkpoint config, never nested state.
    """
    from omega_bridge.metadata_policy import allowed_metadata

    def checkpoint(config):
        if config is None:
            return None
        configurable = config.get("configurable", {})
        checkpoint_id = configurable.get("checkpoint_id")
        if not isinstance(checkpoint_id, str) or not checkpoint_id or configurable.get("checkpoint_ns", "") != "":
            raise ValueError("Expected an SDK checkpoint ID in the root namespace")
        return {"thread_id": configurable["thread_id"], "checkpoint_ns": "", "checkpoint_id": checkpoint_id,
                "checkpoint_map": None}

    return _json_state({
        "values": snapshot.values, "next": list(snapshot.next), "checkpoint": checkpoint(snapshot.config),
        "metadata": allowed_metadata(snapshot.metadata), "created_at": snapshot.created_at,
        "parent_checkpoint": checkpoint(snapshot.parent_config),
        "tasks": _sdk_tasks(snapshot), "interrupts": _sdk_interrupts(snapshot.interrupts),
    })


async def native_thread_states(agent, thread_state, *, limit, checkpoint_id=None, before=None):
    """Root ThreadState rows, newest first, from `checkpoint_id` (inclusive) or strictly `before` one.

    An id this thread's root namespace does not hold answers no rows.
    """
    if type(limit) is not int or limit <= 0:
        raise ValueError("Expected a positive checkpoint history limit")
    if checkpoint_id is not None and before is not None:
        raise ValueError("Expected checkpoint_id or before, not both")
    if thread_state.get("checkpoint_ns", ""):
        raise ValueError("ThreadState rows are root-namespace only")
    database, config = _native_store(agent, thread_state)
    if not _checkpoints_exist(database):
        return []
    config["configurable"]["checkpoint_ns"] = ""
    async with _checkpointer(database, thread_state) as saver:
        selected = {}
        for name, value in (("checkpoint_id", checkpoint_id), ("before", before)):
            if value is None:
                continue
            lookup = {"configurable": {**config["configurable"], "checkpoint_id": value}}
            found = await saver.aget_tuple(lookup)
            if (found is None or found.config["configurable"].get("checkpoint_id") != value
                    or found.config["configurable"].get("checkpoint_ns", "") != ""):
                return []
            selected[name] = lookup
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        rows = []
        if "checkpoint_id" in selected:
            # The SQLite saver lists an id in the config as that one checkpoint: read it, then page before it.
            rows.append(_native_thread_state(await graph.aget_state(selected["checkpoint_id"])))
            selected["before"], limit = selected["checkpoint_id"], limit - 1
        if limit > 0:
            snapshots = graph.aget_state_history(config, limit=limit, before=selected.get("before"))
            try:
                rows.extend([_native_thread_state(snapshot) async for snapshot in snapshots])
            finally:
                await snapshots.aclose()
        return rows


async def native_children(agent, thread_state, checkpoint_id):
    """The declared child namespaces a ROOT checkpoint's tasks carry: [{name, checkpoint_ns}], from the SDK's own
    get_state(subgraphs=True). A task whose graph is created at runtime is never listed."""
    if not isinstance(checkpoint_id, str) or not checkpoint_id:
        raise ValueError("Expected an SDK checkpoint ID")
    database, config = _native_store(agent, thread_state)
    if not _checkpoints_exist(database):
        raise ValueError("Checkpoint not found in this thread's root namespace")
    lookup = {"configurable": {**config["configurable"], "checkpoint_ns": "", "checkpoint_id": checkpoint_id}}
    async with _checkpointer(database, thread_state) as saver:
        if await saver.aget_tuple(lookup) is None:
            raise ValueError("Checkpoint not found in this thread's root namespace")
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        snapshot = await graph.aget_state(lookup, subgraphs=True)
        if _native_snapshot(snapshot)["checkpoint_id"] != checkpoint_id:
            raise ValueError("Checkpoint lookup did not resolve the requested SDK ID")
        declared = {name for name, _ in graph.get_subgraphs()}
        found = []
        for task in snapshot.tasks:
            state = task.state
            namespace = state.config.get("configurable", {}).get("checkpoint_ns") if hasattr(state, "config") else None
            if task.name in declared and isinstance(namespace, str) and namespace.partition(":")[0] == task.name:
                found.append({"name": task.name, "checkpoint_ns": namespace})
        return found


SEED_SUPERSTEPS_MAX = 256
SEED_UPDATES_MAX = 128
SEED_DEADLINE_SECONDS = 25


def _seed_updates(agent, supersteps):
    """LangGraph Platform threads.create supersteps as native StateUpdate lists; ValueError before any write."""
    from langgraph.types import Command, StateUpdate

    # The compiled nodes (which include __start__) plus __input__, as native bulk_update_state accepts. __copy__ needs an
    # existing checkpoint and __end__ clears a thread, so neither is valid on an empty thread.
    nodes = set(agent.nodes) | {"__input__"}
    planned = []
    for step in supersteps:
        updates = []
        for update in step["updates"]:
            if (not isinstance(update, dict) or set(update) - {"values", "as_node", "command"}
                    or ("values" in update) == ("command" in update)
                    or not isinstance(update.get("as_node"), str) or update["as_node"] not in nodes):
                raise ValueError("Expected values or a command, written as a declared node")
            if update["as_node"] == "__input__" and (len(step["updates"]) != 1 or "values" not in update):
                raise ValueError("Native __input__ is the only update of its superstep and has values")
            if "values" in update:
                if not isinstance(update["values"], dict):
                    raise ValueError("Expected state values")
                if update["as_node"] == "__input__":
                    # The graph's INPUT: keys are checked against the input schema, not the state schema.
                    declared = agent.builder.schemas[agent.builder.input_schema]
                    if any(key not in declared for key in update["values"]):
                        raise ValueError("Invalid LangGraph input keys")
                else:
                    _resume_command(agent, {"__omega_command__": {"update": update["values"]}})
                value = update["values"]
            else:
                command = update["command"]
                if not isinstance(command, dict) or not command or set(command) - {"update", "goto"}:
                    raise ValueError("Expected a command with update and/or goto")
                if "update" in command:
                    if not isinstance(command["update"], dict):
                        raise ValueError("Expected command update values")
                    _resume_command(agent, {"__omega_command__": {"update": command["update"]}})
                goto = command.get("goto", ())
                targets = [goto] if isinstance(goto, str) else goto
                if not isinstance(targets, (list, tuple)) or any(not isinstance(name, str) or name not in nodes for name in targets):
                    raise ValueError("Expected command goto declared nodes")
                value = Command(**({"update": command["update"]} if "update" in command else {}),
                                **({"goto": goto} if "goto" in command else {}))
            updates.append(StateUpdate(value, update["as_node"], None))
        planned.append(updates)
    return planned


@_per_call_factory("threads.update")
async def seed_thread(agent, thread_state, *, supersteps):
    """Seed an EMPTY thread natively (threads.create supersteps): one SDK checkpoint per superstep, no node runs.

    Atomic within this process: any failure after the first write deletes every checkpoint of this thread
    (shielded from cancellation). A hard kill mid-seed can leave committed supersteps; Studio then deletes the
    thread. A thread with a root checkpoint raises FileExistsError untouched. Invalid updates raise ValueError
    (after the rollback)."""
    if (not isinstance(supersteps, list) or not 1 <= len(supersteps) <= SEED_SUPERSTEPS_MAX
            or any(not isinstance(step, dict) or set(step) != {"updates"} or not isinstance(step["updates"], list)
                   or not 1 <= len(step["updates"]) <= SEED_UPDATES_MAX for step in supersteps)):
        raise ValueError(f"Expected 1-{SEED_SUPERSTEPS_MAX} supersteps of 1-{SEED_UPDATES_MAX} updates")
    database, config = _native_store(agent, thread_state)
    planned = _seed_updates(agent, supersteps)
    import asyncio
    from langgraph.errors import InvalidUpdateError

    thread_id = config["configurable"]["thread_id"]
    root = {"configurable": {**config["configurable"], "checkpoint_ns": ""}}
    async with _checkpointer(database, thread_state) as saver:
        await saver.setup()
        if await saver.aget_tuple(root) is not None:
            raise FileExistsError("The thread already has native state")
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        try:
            # Under the client's 30 s timeout, so a slow seed rolls back before the caller gives up (it cannot preempt a
            # reducer that blocks synchronously; Studio fences the thread on an unconfirmed outcome for that case).
            await asyncio.wait_for(graph.abulk_update_state(root, planned), SEED_DEADLINE_SECONDS)
            seeded = await graph.aget_state(root)
            identity = seeded.config["configurable"].get("checkpoint_id")
            if not isinstance(identity, str) or not identity:
                raise RuntimeError("The seeded thread has no checkpoint identity")
            result = {"checkpointId": identity, "next": list(seeded.next), "values": _json_state(seeded.values)}
        except BaseException as error:
            # Keep deletion alive through cancellation, as _stateless_checkpoints does.
            cleanup = asyncio.ensure_future(saver.adelete_thread(thread_id))
            while True:
                try:
                    await asyncio.shield(cleanup)
                    break
                except asyncio.CancelledError:
                    if cleanup.done():
                        cleanup.result()
                        raise
            if isinstance(error, (TypeError, InvalidUpdateError)):
                raise ValueError("Invalid LangGraph seed update") from None
            raise
    return result


async def replay(agent, input, thread_state, *, checkpoint_id):
    """Replay an existing root checkpoint, or a declared subgraph's own (checkpointer=True child) when thread_state names
    checkpoint_ns; original input and Omega history are not injected."""
    if thread_state.get("resume") is not None:
        yield {"kind": "error", "message": "LangGraph resume is unsupported", "code": "unsupported_resume"}
        return
    if input is not None and not isinstance(input, dict):
        raise TypeError("Expected the graph's native JSON state input or None")
    if not isinstance(checkpoint_id, str) or not checkpoint_id:
        raise ValueError("Expected an SDK checkpoint ID")
    from langgraph.errors import GraphRecursionError

    context_options = _context_options(agent, thread_state)
    # The per-run options of an ordinary run, with its rules: breakpoints, durability and extra stream modes.
    run_breakpoints = {name: thread_state[key] for key, name in (("interruptBefore", "interrupt_before_nodes"),
                                                                  ("interruptAfter", "interrupt_after_nodes")) if key in thread_state}
    if run_breakpoints and any(value != "*" and (not isinstance(value, list) or not set(value) <= _breakpoint_names(agent))
                               for value in run_breakpoints.values()):
        yield {"kind": "error", "message": "Per-run breakpoints name a node this graph does not have", "code": "invalid_breakpoint"}
        return
    durability = thread_state.get("durability", "sync")
    if durability not in ("exit", "async", "sync"):
        raise ValueError("Invalid LangGraph durability")
    stream_modes = thread_state.get("streamModes", [])
    if not isinstance(stream_modes, list) or any(mode not in ("debug", "tasks", "events") for mode in stream_modes):
        raise ValueError("Invalid LangGraph stream modes")
    native_streams = thread_state.get("nativeStreams") is True and thread_state["contentLane"] is True
    replay_ns = thread_state.get("checkpoint_ns", "")
    database, config = _native_store(agent, thread_state, allow_subgraphs=True, replay=True)
    state_edit = database.parent / "state-edit.json"
    if state_edit.is_symlink() or state_edit.with_name("state-edit-intent.json").is_symlink():
        raise ValueError("Invalid adapter interrupt state file")
    thread_id = config["configurable"]["thread_id"]
    latest = {"configurable": dict(config["configurable"])}
    config["configurable"]["checkpoint_id"] = checkpoint_id
    if replay_ns:
        config["configurable"]["checkpoint_ns"] = replay_ns
    directory = database.parent
    refusal, replay_pause = directory / "interrupt-refused.json", directory / "replay-interrupt.json"
    static_pause = directory / "static-interrupt.json"
    if any(path.is_symlink() for path in (refusal, replay_pause, static_pause)):
        raise ValueError("Invalid adapter interrupt state file")
    result = None
    async with (_checkpointer(database, thread_state) as saver,
                _execution_store(agent, thread_state) as store, _execution_cache(agent, thread_state) as cache):
        # Explicit namespace and ID prevent unknown/foreign IDs from falling back to latest.
        lookup = {"configurable": {**config["configurable"], "checkpoint_ns": replay_ns}}
        if await saver.aget_tuple(lookup) is None:
            raise ValueError("Checkpoint not found in this thread's " + ("subgraph namespace" if replay_ns else "root namespace"))
        # Per-run breakpoints join the compiled ones for this run only; a replay then pauses at them as an ordinary run does.
        breakpoints = {name: "*" if "*" in (getattr(agent, name), value) else [*getattr(agent, name), *(
            node for node in value if node not in getattr(agent, name) and node in agent.nodes)]
            for name, value in run_breakpoints.items()}
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels), "store": store, **cache, **breakpoints})
        snapshot = await graph.aget_state(lookup)
        if _native_snapshot(snapshot, replay_ns)["checkpoint_id"] != checkpoint_id:
            raise ValueError("Checkpoint lookup did not resolve the requested SDK ID")
        # A target with a pending interrupt, or compile-time breakpoints, replay as native does:
        # the pause is reached again and answered through the normal resume path.
        previous = await saver.aget_tuple(latest)
        previous_head = previous.config["configurable"]["checkpoint_id"]
        head = await graph.aget_state(latest, subgraphs=True)
        if any(task.interrupts for task in head.tasks) and not await _interrupt_tasks(graph, head, saver, allow_runtime=True):
            raise ValueError("LangGraph interrupts are unsupported for replay at this thread head")
        _PROOF_DEADLINE.set(None)  # The pre-run proof's budget ends here; a pause decided after the replay ran starts its own.
        identity = ["checkpoints"] if thread_state.get("checkpointIdentity") is True else []
        task_status = (_TaskStatus(_drawn_group_ids(agent, _is_functional(agent)), thread_state["contentLane"])
                       if thread_state.get("taskStatus") is True else None)
        status_modes = ["tasks"] if task_status is not None and "tasks" not in stream_modes else []
        if "events" in stream_modes:
            events = _native_events(graph, None, config, thread_state["contentLane"],
                                    stream_mode=["messages", "updates", "values", "custom", *identity,
                                                 *(mode for mode in stream_modes if mode != "events"), *status_modes],
                                    durability=durability, subgraphs=True, **context_options)
        else:
            events = graph.astream(None, config=config,
                                   stream_mode=["messages", "updates", "values", "custom", *identity, *stream_modes, *status_modes],
                                   version="v1", durability=durability, subgraphs=True, **context_options)
        have_values, streamed_text, output = False, False, None
        interrupted = False
        updated, pending_checkpoints = set(), []
        try:
            async for namespace, mode, value in events:
                if mode == "events":
                    yield value
                    continue
                if task_status is not None:
                    if mode == "tasks":
                        for frame in task_status.task(namespace, value):
                            yield frame
                        if status_modes:
                            continue  # Internal only: the caller did not ask for the `tasks` stream.
                    elif mode == "updates":
                        for frame in task_status.update(namespace, value):
                            yield frame
                if mode in ("debug", "tasks"):
                    if mode == "debug":
                        value = _masked_debug_part(value)  # Same mask (and metadata policy) as the run path's graph_debug.
                        if value is None:
                            continue
                    yield {"kind": "update", "node": _update_node(namespace, "graph"), "data": {
                        "event": "graph_debug" if mode == "debug" else "graph_task", "payload": _json_state(value)}}
                    continue
                if native_streams and mode in ("values", "updates", "messages", "custom") and (
                        not namespace or _declared_message_namespace(graph, namespace)):
                    native = _native_frame(mode, namespace, value)
                    if mode == "messages":
                        if native["text"]:
                            streamed_text = True
                        yield native
                        continue
                    if mode == "custom":
                        json_value(value)
                        yield native
                        continue
                    yield native
                elif native_streams and mode == "messages":
                    if _text(value[0]):
                        streamed_text = True
                    continue  # An undeclared (runtime) graph's messages stay unpublished, as on a run.
                if mode == "custom":
                    yield {"kind": "custom", "name": "langgraph", "data": json_value(value)}
                    continue
                if isinstance(value, dict) and "__interrupt__" in value:
                    interrupted = True
                    # As in run, drain before reading pending writes or publishing a pause.
                    continue
                if mode == "messages" and thread_state["contentLane"]:
                    text = _text(value[0])
                    if text:
                        streamed_text = True  # As in run: published child text suppresses the root-state fallback.
                        yield {"kind": "message", "text": text,
                               **({"namespace": list(namespace)} if namespace else {})}
                elif mode == "updates" and isinstance(value, dict):
                    nodes = [node for node in value if node != "__metadata__"]
                    if not namespace:
                        updated.update(nodes)
                    for node in nodes:
                        node_id = _update_node(namespace, node)
                        yield {"kind": "update", "node": node_id, "data": {"event": "graph_update"}}
                elif mode == "values" and not namespace:
                    output, have_values = value, True
                elif mode == "checkpoints" and not namespace and value["config"]["configurable"].get("checkpoint_ns", "") == "":
                    frame = {"kind": "checkpoint", "checkpointId": value["config"]["configurable"]["checkpoint_id"],
                             "next": list(value["next"])}
                    # As run: sync streams its identity at once; other modes confirm persistence after settlement.
                    if durability == "sync":
                        yield frame
                    else:
                        pending_checkpoints.append((value["config"], frame))
            for checkpoint_config, frame in pending_checkpoints:
                saved = await saver.aget_tuple(checkpoint_config)
                if saved is not None and saved.config["configurable"]["checkpoint_id"] == frame["checkpointId"]:
                    yield frame
            if interrupted and replay_ns:
                # Native writes no new root checkpoint here: the pause is the thread head's own pending task, answered
                # through the ordinary resume path with the same per-task proof as a run's pause.
                _remove_marker(static_pause)
                state = await graph.aget_state(latest, subgraphs=True)
                pending = await _interrupt_tasks(graph, state, saver)
                replay_pause.unlink(missing_ok=True)
                if pending:
                    result = _interrupt_frame([task.interrupts[0] for task in pending], thread_state)
                else:
                    _publish_marker(refusal, [thread_id, state.config["configurable"].get("checkpoint_id")])
                    result = {"kind": "error", "message": "LangGraph runtime-created subgraph or simultaneous interrupts are unsupported",
                              "code": "unsupported_interrupt"}
            elif interrupted:
                _remove_marker(static_pause)  # Before any read that decides the new pause (see run).
                state, head = await _interrupt_snapshot(graph, config, previous_head)
                _save_replay_pause(replay_pause, thread_id, state, head)
                pending = await _replay_interrupt_tasks(graph, state, saver, allow_runtime=True)
                # Compiled interrupt_before/after and per-run breakpoints pause a replay as they pause an ordinary run.
                breakpoint = await _static_breakpoint(graph, state, updated, saver)
                if pending:
                    result = _interrupt_frame([pause for task in pending for pause in task.interrupts], thread_state)
                elif breakpoint is not None:
                    leaf = await _pause_leaf(graph, state, saver)
                    _publish_marker(static_pause, [thread_id, state.config["configurable"].get("checkpoint_id"), dict(breakpoint), leaf])
                    result = {"kind": "interrupt", "value": dict(breakpoint),
                              **({"pause": "breakpoint", **_pause_path_fields(breakpoint, leaf)}
                                 if thread_state.get("pauseMarker") is True else {})}
                else:
                    _publish_marker(refusal, [thread_id, state.config["configurable"].get("checkpoint_id")])
                    result = {"kind": "error", "message": "LangGraph interrupt origin is unproven or involves a runtime-created child beside other pauses",
                              "code": "unsupported_interrupt"}
            if result is None:
                if not have_values:
                    raise RuntimeError("Graph ended without a state value")
                if not streamed_text and thread_state["contentLane"] and isinstance(output, dict):
                    messages = output.get("messages")
                    if isinstance(messages, list) and messages and getattr(messages[-1], "type", None) == "ai":
                        text = _text(messages[-1])
                        if text:
                            yield {"kind": "message", "text": text}
                result = {"kind": "final", "output": _json_state(output)}
                replay_pause.unlink(missing_ok=True)
            await _settle_state_edit(state_edit, saver, config)
        except GraphRecursionError as error:
            result = _recursion_failure(error)
            await _settle_state_edit(state_edit, saver, config, completed=False)
        finally:
            await events.aclose()
    # As in run, close the SDK stream and owned saver before publishing a terminal.
    yield result


replay = _per_run_factory(replay)


def _is_model_call_exception(error):
    """True when the exception originated inside a chat/LLM model invocation (keep public frame neutral)."""
    import traceback
    tb = getattr(error, "__traceback__", None)
    if tb is None:
        return False
    for frame in traceback.extract_tb(tb):
        fn = (frame.filename or "").replace("\\", "/").lower()
        name = (frame.name or "").lower()
        if "/langchain_core/language_models/" in fn or "/language_models/" in fn:
            return True
        if name in ("_generate", "_agenerate", "_stream", "_astream") and "model" in fn:
            return True
    return False


def _caller_strings(*values):
    """The string values (4+ characters) the caller sent, longest first, so error text can be redacted of them."""
    found = set()
    stack = list(values)
    visited = 0
    while stack and visited < 10_000:
        value = stack.pop()
        visited += 1
        if isinstance(value, str):
            if len(value) >= 4:
                found.add(value)
        elif isinstance(value, dict):
            stack.extend(value.values())
        elif isinstance(value, (list, tuple)):
            stack.extend(value)
    return sorted(found, key=len, reverse=True)


def _format_langgraph_error(error, caller_values=()):
    """Format exception class + secret-masked message for both stderr and error frame.

    `caller_values` are strings the caller sent with the run; each is replaced by [REDACTED]. So is every value of
    8 or more characters in this process's environment: the declared-variable list (OMEGA_BRIDGE_DEPLOY_DECLARED_ENV)
    never reaches this child, so a deployed variable cannot be told apart by its name here, and 8 is the floor
    bootstrap.py applies to declared names. Longest first, so a shorter value never splits a longer one.
    """
    name = type(error).__name__
    raw = str(error).strip()
    if not raw:
        return name
    masked = raw
    hidden = set(caller_values)
    hidden.update(value for value in os.environ.values() if value and len(value) >= 8)
    for value in sorted(hidden, key=len, reverse=True):
        masked = masked.replace(value, "[REDACTED]")
    try:
        from ..bootstrap import _sanitize_error_text
        masked = _sanitize_error_text(masked)
    except Exception:
        pass
    for env_key, env_val in os.environ.items():
        if not env_val or len(env_val) < 4:
            continue
        upper = env_key.upper()
        if any(tok in upper for tok in ("KEY", "SECRET", "TOKEN", "PASSWORD", "CREDENTIAL", "AUTH")) or env_val in masked:
            if env_val in masked and (any(tok in upper for tok in ("KEY", "SECRET", "TOKEN", "PASSWORD", "CREDENTIAL", "AUTH")) or env_key in os.environ.get("OMEGA_DEPLOY_SECRET_NAMES", "").split(",")):
                masked = masked.replace(env_val, "[REDACTED]")
    if len(masked) > 400:
        masked = masked[:397] + "..."
    return f"{name}: {masked}"
