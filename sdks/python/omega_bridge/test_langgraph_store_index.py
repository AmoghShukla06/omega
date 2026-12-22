"""Deterministic local Store index parity against the real pinned native SDK.

No model or external network. The existing hash-bound selection helper supplies
child transport and reporting only; the native oracle never imports the project,
registry, or adapter. This is Python child proof, not deployment evidence.

Suites: "baseline" holds controls that pass before and after the fix; "red" holds
positive feature cases; "fix-only" holds refusal and ownership cases (the baseline
refuses every "store" key before importing anything, so its refusals pass
vacuously). "controls" is baseline plus fix-only. EXPECTED names each case's
baseline outcome, a RED including the stage that must fail; --expect requires it.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import site
import sys
import tempfile
from typing import TypedDict
from unittest.mock import patch

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
# Raw langgraph.json text shared with Studio's foreign-sources.test.ts.
CORPUS_FILE = Path(__file__).with_name("test_langgraph_store_index_corpus.json")
CORPUS_IDS = ("dims-2.0", "dims-2e0", "dims-1.5", "dims-true", "extra-store-key", "extra-index-key",
              "keyword-module", "keyword-package", "keyword-export", "keyword-constant-export")
CORPUS = None
GRAPHS = {"chosen": "./selected.py:agent"}
# The graph node reports type(store).__name__: Postgres mode runs on the native AsyncPostgresStore, SQLite on the TTL-aware Store.
BACKEND = "AsyncPostgresStore" if P.is_pg() else "TTLStore"
INDEX = {"embed": "./fixture_embed.py:embed", "dims": 2, "fields": ["text"]}
# Reject whole-document JSON and decoy fields: fields -> SDK text_fields is required.
EMBED_SOURCE = '''def embed(texts):
    vectors = {"north": [1.0, 0.0], "diagonal": [0.6, 0.8], "south": [-1.0, 0.0]}
    return [vectors[text] for text in texts]
'''
# A bare query token distinct from every stored label and decoy value: stored text
# can never stand in for it.
QUERY_TOKEN = "polar"
# Omitted fields embed the whole document: only the bare query token may arrive
# unwrapped; every other input must parse as exactly one whole stored document.
WHOLE_EMBED_SOURCE = '''import json

def embed(texts):
    vectors = {"north": [1.0, 0.0], "diagonal": [0.6, 0.8], "south": [-1.0, 0.0]}
    rows = []
    for text in texts:
        if text == "polar":
            rows.append(vectors["north"])
            continue
        document = json.loads(text)
        label = document.get("text") if isinstance(document, dict) else None
        if label not in vectors or document != {"text": label, "decoy": "must not embed"}:
            raise ValueError("embedded input is not the whole stored document")
        rows.append(vectors[label])
    return rows
'''
# Reopen phase: only the query token may be embedded, so re-embedding persisted items
# (under either the old or the changed fields) raises.
QUERY_EMBED_SOURCE = '''def embed(texts):
    if any(text != "polar" for text in texts):
        raise ValueError("persisted items were re-embedded")
    return [[1.0, 0.0] for _ in texts]
'''
# For the fresh write, the old text field, whole document and all persisted field
# values are invalid inputs. Only the new decoy value and the search query embed.
FRESH_EMBED_SOURCE = '''def embed(texts):
    vectors = {"fresh decoy": [-0.8, -0.6], "fresh query": [-0.8, -0.6]}
    return [vectors[text] for text in texts]
'''
# Nested selectors must load the named nested file, never a same-basename root module.
ROOT_EMBED_TRAP = 'raise RuntimeError("root fixture_embed.py is not the selected embedder")\n'
# Provider-string embed ("openai:fake-model"): the project's own stand-in for langchain_openai, deterministic,
# two dimensions, offline. It needs FAKE_EMBED_KEY, as the real package needs its key, and records the models it was asked for.
PROVIDER_INDEX = {"embed": "openai:fake-model", "dims": 2, "fields": ["text"]}
FAKE_OPENAI_SOURCE = '''import os
from langchain_core.embeddings import Embeddings

MODELS = []
VECTORS = {"north": [1.0, 0.0], "diagonal": [0.6, 0.8], "south": [-1.0, 0.0]}


class OpenAIEmbeddings(Embeddings):
    def __init__(self, model, **kwargs):
        if not os.environ.get("FAKE_EMBED_KEY"):
            raise ValueError("FAKE_EMBED_KEY is not set")
        MODELS.append(model)
        self.model = model

    def embed_documents(self, texts):
        return [list(VECTORS[text]) for text in texts]

    def embed_query(self, text):
        return list(VECTORS[text])

    async def aembed_documents(self, texts):
        return self.embed_documents(texts)

    async def aembed_query(self, text):
        return self.embed_query(text)
'''
# The two fixed refusals of a provider-string embed: no langchain package, and a langchain release whose provider table has neither name.
MISSING_LANGCHAIN = "A provider-string store.index.embed needs the installed langchain package"
UNSUPPORTED_LANGCHAIN = "A provider-string store.index.embed does not support this installed langchain release"
STUB_LANGCHAIN_FILES = ("langchain/__init__.py", "langchain/embeddings/__init__.py", "langchain/embeddings/base.py")


def stub_langchain_base(table):
    """A langchain.embeddings.base that names its provider table `table` (or none); it imports nothing."""
    return "" if table is None else f"{table} = {{'openai': ('langchain_openai', 'OpenAIEmbeddings')}}\n"


@contextlib.contextmanager
def stub_langchain(parent, table="_BUILTIN_PROVIDERS", interpreter_site=False):
    """A stub langchain package under `parent`, found first on sys.path, in this process.

    With interpreter_site, `parent` also stands for the running interpreter's own site-packages directory. Any langchain
    the process already holds is set aside and put back, so a stub never leaks into another case.
    """
    for relative in STUB_LANGCHAIN_FILES:
        (parent / relative).parent.mkdir(parents=True, exist_ok=True)
        (parent / relative).write_text(stub_langchain_base(table) if relative.endswith("base.py") else "", encoding="utf-8")
    held = {name: module for name, module in sys.modules.items() if name == "langchain" or name.startswith("langchain.")}
    for name in held:
        del sys.modules[name]
    try:
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(sys, "path", [str(parent), *sys.path]))
            if interpreter_site:
                stack.enter_context(patch.object(site, "getsitepackages", lambda *args: [str(parent)]))
            yield
    finally:
        for name in [name for name in sys.modules if name == "langchain" or name.startswith("langchain.")]:
            del sys.modules[name]
        sys.modules.update(held)


# The baseline's generic discovery refusal: the only describe answer an expected RED accepts.
DISCOVERY_REFUSAL = [{
    "id": "discovery-error", "label": "Adapter discovery failed",
    "framework": None, "state": "replay", "streams": [],
    "interrupts": False, "requiredEnv": [],
    "loadError": {"code": "discovery_failed", "message": "Adapter discovery failed", "hint": None},
}]
SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.store.base import BaseStore
from langgraph.config import get_store

class State(TypedDict):
    query: str
    rows: list[dict]
    backend: str

async def memory(state, *, store: BaseStore):
    for key in ("south", "north", "diagonal"):
        await store.aput(("vectors",), key, {"text": key, "decoy": "must not embed"})
    rows = await store.asearch(("vectors",), query=state["query"], limit=3)
    return {"rows": [{"key": item.key, "score": item.score} for item in rows],
            "backend": type(store).__name__}

builder = StateGraph(State)
builder.add_node("memory", memory)
builder.add_edge(START, "memory")
builder.add_edge("memory", END)
agent = builder.compile()
'''
SYNC_SOURCE = SOURCE.replace(
    "async def memory(state, *, store: BaseStore):",
    "def memory(state):\n    store = get_store()"
).replace("await store.aput", "store.put").replace("await store.asearch", "store.search")
# The one graph again; its node also reports which models the project's stand-in was asked for.
PROVIDER_SOURCE = SOURCE.replace("    backend: str\n", "    backend: str\n    models: list[str]\n").replace(
    '"backend": type(store).__name__}', '"backend": type(store).__name__,\n            "models": sorted(set(__import__("langchain_openai").MODELS))}')
OWN_SOURCE = SOURCE.replace("agent = builder.compile()", '''from langgraph.store.memory import InMemoryStore
user_store = InMemoryStore()
agent = builder.compile(store=user_store)''')
# One graph throughout: disable the initial writes to query persisted items, then
# opt into just the fresh write to exercise the reopened index's field selection.
REOPEN_SOURCE = SOURCE.replace("    backend: str\n", "    backend: str\n    write: bool\n    fresh: bool\n").replace(
    '    for key in ("south", "north", "diagonal"):\n',
    '    if state.get("fresh"):\n'
    '        await store.aput(("vectors",), "fresh", {"text": "old field", "decoy": "fresh decoy"})\n'
    '    for key in (("south", "north", "diagonal") if state.get("write", True) else ()):\n')
STAGES = {"start", "oracle", "describe", "attribution", "readiness", "run", "result", "refusal",
          "reopen-describe", "reopen-run", "reopen-result"}
# Baseline (edf6c2ef) outcome per case; every case must PASS once fixed. The baseline
# registry raises on any store key besides ttl before importing project code,
# so indexed cases fail at "describe" and refusals pass vacuously. "describe" is only
# the exact discovery refusal of a project that is ready without "store" (see
# indexed_ready); transport/protocol faults are harness errors, other readiness
# failures are "readiness" or "attribution" and never match the baseline.
EXPECTED = {
    "test_independent_native_sdk_oracle_ranks_with_scores": "PASS",
    "test_no_index_retains_native_unscored_store_behavior": "PASS",
    "test_selected_graph_can_append_and_insert_unrelated_import_hooks": "PASS",
    "test_first_run_resolves_finder_registered_through_preloaded_meta_path": "PASS",
    "test_selected_parent_inserting_a_front_finder_keeps_the_guard_first": "RED:result",
    "test_async_injected_store_asearch_honors_local_embed_dims_and_fields": "RED:describe",
    "test_sync_get_store_search_matches_native_semantic_ranking": "RED:describe",
    "test_omitted_fields_embed_the_whole_document_like_native": "RED:describe",
    "test_integral_float_dims_is_admitted_like_studio": "RED:describe",
    "test_integral_exponent_dims_is_admitted_like_studio": "RED:describe",
    "test_nested_namespace_embed_selector_still_loads": "RED:describe",
    "test_nested_package_embed_selector_still_loads": "RED:describe",
    "test_two_level_namespace_embed_selector_still_loads": "RED:describe",
    "test_reopened_store_answers_query_from_persisted_items": "RED:describe",
    "test_changed_fields_on_reopen_do_not_reembed_persisted_items": "RED:describe",
    "test_shadowing_package_for_selected_embed_file_refused_before_execution": "PASS",
    "test_shadowing_module_for_selected_embed_parent_refused_before_execution": "PASS",
    "test_valid_parent_initializer_above_shadowed_embed_leaf_never_executes": "PASS",
    "test_parent_traversal_embed_refused_before_project_import": "PASS",
    "test_absolute_outside_embed_refused_before_project_import": "PASS",
    "test_symlink_outside_embed_refused_before_project_import": "PASS",
    "test_python_keyword_embed_module_refused_without_import": "PASS",
    "test_python_keyword_embed_package_refused_without_import": "PASS",
    "test_python_keyword_embed_export_refused_without_import": "PASS",
    "test_python_constant_embed_export_refused_without_import": "PASS",
    "test_fractional_dims_refused_without_import": "PASS",
    "test_boolean_dims_refused_without_import": "PASS",
    "test_extra_store_key_refused_without_import": "PASS",
    "test_extra_index_key_refused_without_import": "PASS",
    "test_dotted_embed_selector_refused_without_import": "PASS",
    "test_cached_module_name_conflict_refused_without_import": "PASS",
    "test_configured_index_serves_an_own_store_graph_from_the_indexed_deployment_store": "RED:describe",
    # Provider-string embed (a08978a5 base): the RED stage is where the unfixed registry refuses the project.
    "test_embed_provider_string_runs": "RED:describe",
    "test_embed_provider_native_oracle": "RED:describe",
    "test_embed_provider_http_semantic": "RED:describe",
    "test_embed_provider_missing_key_fails_run_not_catalog": "RED:describe",
    "test_embed_path_without_dot_slash_is_normalised": "RED:attribution",
    "test_embed_provider_refused_forms": "PASS",
    "test_embed_provider_langchain_shadow_not_executed": "RED:refusal",
    # Provider-string embed review fixes: in-process, so the baseline stage is where the unfixed registry answers differently.
    "test_embed_provider_langchain_in_project_venv_accepted": "RED:result",
    "test_embed_provider_table_renamed_accepted": "RED:result",
    "test_embed_provider_table_missing_named": "RED:refusal",
    "test_embed_provider_root_shadow_still_refused": "RED:refusal",
    "test_embed_local_path_unchanged": "PASS",
}


class OracleState(TypedDict):
    query: str
    rows: list[dict]
    backend: str


def native_embed(texts):
    # Independent callable; not imported from the fixture or resolved by Omega.
    coordinates = {"north": (1.0, 0.0), "south": (-1.0, 0.0), "diagonal": (0.6, 0.8)}
    return [list(coordinates[text]) for text in texts]


def native_whole_embed(texts):
    # Independent whole-document embedder: only the bare query token is unwrapped and
    # every other input must parse as exactly its whole stored document.
    coordinates = {"north": (1.0, 0.0), "south": (-1.0, 0.0), "diagonal": (0.6, 0.8)}
    rows = []
    for text in texts:
        if text == QUERY_TOKEN:
            rows.append(list(coordinates["north"]))
            continue
        document = json.loads(text)
        label = document.get("text") if isinstance(document, dict) else None
        if label not in coordinates or document != {"text": label, "decoy": "must not embed"}:
            raise ValueError("native input is not the whole stored document")
        rows.append(list(coordinates[label]))
    return rows


def native_query_embed(texts):
    # Independent reopen embedder: persisted items must never be re-embedded.
    if any(text != QUERY_TOKEN for text in texts):
        raise ValueError("native store re-embedded persisted items")
    return [[1.0, 0.0] for _ in texts]


async def native_turn(database, indexed=True, write=True, whole=False, fields=("text",), query="north",
                      embed=native_embed):
    from langgraph.graph import StateGraph, START, END
    from langgraph.store.sqlite.aio import AsyncSqliteStore

    async def search(state, *, store):
        if write:
            for label in ("south", "north", "diagonal"):
                await store.aput(("vectors",), label, {"text": label, "decoy": "must not embed"})
        hits = await store.asearch(("vectors",), query=state["query"], limit=3)
        return {"rows": [{"key": hit.key, "score": hit.score} for hit in hits],
                "backend": type(store).__name__}

    if not indexed:
        index = None
    elif whole:
        index = {"embed": native_whole_embed, "dims": 2}
    else:
        index = {"embed": embed, "dims": 2, "text_fields": list(fields)}
    async with AsyncSqliteStore.from_conn_string(str(database), index=index) as store:
        await store.setup()
        graph = StateGraph(OracleState)
        graph.add_node("search", search)
        graph.add_edge(START, "search")
        graph.add_edge("search", END)
        return await graph.compile(store=store).ainvoke({"query": query})


async def native_reopen(database, fields=("text",)):
    # Write and close, then query the persisted items from a freshly opened store without
    # writing, with a query-only embedder and a token no persisted text carries.
    await native_turn(database)
    return await native_turn(database, write=False, fields=fields, query=QUERY_TOKEN, embed=native_query_embed)


@contextlib.contextmanager
def project(source=SOURCE, index=INDEX, embed_source=EMBED_SOURCE):
    config = {"graphs": GRAPHS}
    if index is not None:
        config["store"] = {"index": index}
    with S.project(source, config=config, extras={"fixture_embed.py": embed_source}) as root:
        yield root


def request(runtime, thread="stable", **extra):
    previous = S.INPUT
    S.INPUT = {"query": "north", **extra}
    try:
        return S.request(runtime, "chosen", thread)
    finally:
        S.INPUT = previous


@contextlib.contextmanager
def provider_project(index=PROVIDER_INDEX, source=PROVIDER_SOURCE, extras=None, graphs=GRAPHS):
    config = {"graphs": graphs, "store": {"index": index}}
    files = {"langchain_openai/__init__.py": FAKE_OPENAI_SOURCE, "second.py": source, **(extras or {})}
    with S.project(source, config=config, extras=files) as root:
        yield root


@contextlib.contextmanager
def fake_embed_key(value="fake-key"):
    """The harness builds each child's env from scratch; add only the stand-in's own key to it."""
    original = S.HARNESS._child_env
    with patch.object(S.HARNESS, "_child_env", lambda *args: {**original(*args), "FAKE_EMBED_KEY": value}):
        yield


@contextlib.contextmanager
def native_fake_openai():
    """The same stand-in as an importable langchain_openai for the native oracle in this process."""
    import types
    from langchain.embeddings import base

    module = types.ModuleType("langchain_openai")
    exec(compile(FAKE_OPENAI_SOURCE, "langchain_openai", "exec"), module.__dict__)
    base._get_embeddings_class_creator.cache_clear()
    try:
        with patch.dict(sys.modules, {"langchain_openai": module}), patch.dict(os.environ, {"FAKE_EMBED_KEY": "fake-key"}):
            yield module
    finally:
        base._get_embeddings_class_creator.cache_clear()


def store_op(runtime, name, **fields):
    import http.client

    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/store/op", json.dumps({"entryId": "chosen", "op": name, **fields}).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        return response.status, json.loads(response.read(1048577))
    finally:
        connection.close()


def corpus_config(case_id):
    (config,) = [case["config"] for case in CORPUS["cases"] if case["id"] == case_id]
    return config


def cases():
    class StagedResult(S.Result):
        def addFailure(self, test, error):
            super().addFailure(test, error)
            # Only the case's own fixed stage label: never assertion payloads, paths or tokens.
            self.rows[-1]["stage"] = test.stage if test.stage in STAGES else "unknown"

    class Staged(S.Assertions):
        stage = "start"

        def describe_entries(self, runtime):
            # Transport/protocol faults are harness errors, not product REDs.
            status, description = runtime.get("describe")
            if status != 200 or not isinstance(description, dict) or description.get("protocol") != "omega-bridge/1":
                raise RuntimeError("describe_transport_or_protocol_failed")
            return description.get("entries")

        def assert_chosen_ready(self, entries):
            self.assertIsInstance(entries, list)
            self.assertEqual(len(entries), 1)
            entry = entries[0]
            self.assertIsInstance(entry, dict)
            self.assertEqual(entry.get("id"), "chosen")
            self.assertNotIn("loadError", entry)
            self.assertEqual(entry.get("framework"), "langgraph")
            self.assertEqual(entry.get("state"), "native")
            self.assertIs(entry.get("interrupts"), True)
            self.assertIsInstance(entry.get("streams"), list)
            self.assertIn("update", entry["streams"])

        def indexed_ready(self, runtime, root):
            # A baseline RED is only the exact discovery refusal, attributed to the "store"
            # setting: the registry names the unsupported setting, and a store-less control on
            # the same project is ready in a fresh child.
            entries = self.describe_entries(runtime)
            if entries == DISCOVERY_REFUSAL and entries[0]["interrupts"] is False:
                self.stage = "attribution"
                status, _ = request(runtime)
                self.assertEqual(status, 400)
                config = root / "langgraph.json"
                # The same hash-bound registry's own reason, in-process (the baseline raises it
                # before any project import); any module the call loads is dropped again.
                loaded = set(sys.modules)
                try:
                    S.REGISTRY.selected_catalog(root, config, [])
                    reason = None
                except Exception as error:
                    reason = str(error) if type(error) is ValueError else "other"
                finally:
                    for name in set(sys.modules) - loaded:
                        sys.modules.pop(name, None)
                self.assertEqual(reason, "Unsupported LangGraph store settings")
                original = config.read_bytes()
                document = json.loads(original)
                del document["store"]
                config.write_text(json.dumps(document), encoding="utf-8")
                try:
                    with S.child(root, root / ".data-attribution") as control:
                        self.assert_chosen_ready(self.describe_entries(control))
                finally:
                    config.write_bytes(original)
                self.stage = "describe"
                self.fail("store index refused at discovery")
            self.stage = "readiness"
            self.assert_chosen_ready(entries)

        def provider_ready(self, runtime):
            # A baseline RED is only the exact discovery refusal of a project that is otherwise ready.
            entries = self.describe_entries(runtime)
            if entries == DISCOVERY_REFUSAL:
                self.stage = "describe"
                self.fail("provider-string embed refused at discovery")
            self.stage = "readiness"
            return entries

        def provider_run(self, runtime, thread="stable"):
            self.provider_ready(runtime)
            self.stage = "run"
            status, frames = request(runtime, thread)
            self.assertEqual(status, 200)
            output = self.terminal(frames)["output"]
            self.stage = "result"
            return output

        def ranked(self, source, index=INDEX, *, raw=None, embed_source=EMBED_SOURCE, whole=False, query="north"):
            with project(source, index, embed_source) as root:
                if raw is not None:
                    (root / "langgraph.json").write_text(raw, encoding="utf-8")
                self.stage = "oracle"
                expected = asyncio.run(native_turn(root / "native.sqlite3", whole=whole, query=query))
                self.assertEqual([row["key"] for row in expected["rows"]], ["north", "diagonal", "south"])
                with S.child(root) as runtime:
                    self.indexed_ready(runtime, root)
                    self.stage = "run"
                    status, frames = request(runtime, query=query)
                    self.assertEqual(status, 200)
                    actual = self.terminal(frames)["output"]
                    self.stage = "result"
                    self.assertEqual((expected["backend"], actual["backend"]), ("AsyncSqliteStore", BACKEND))
                    self.assertEqual(actual["query"], query)
                    self.assertEqual([row["key"] for row in actual["rows"]], ["north", "diagonal", "south"])
                    for row, oracle, score in zip(actual["rows"], expected["rows"], (1.0, 0.6, -1.0), strict=True):
                        self.assertIsInstance(row["score"], (int, float))
                        self.assertAlmostEqual(oracle["score"], score, places=5)
                        self.assertAlmostEqual(row["score"], oracle["score"], places=5)
                    self.assertTrue(any(frame["kind"] == "update" and frame["node"] == "memory" for frame in frames))

        def reopened(self, fields, *, fresh_write=False):
            # Phase 1 writes through the indexed Store; a new child then only queries, on a new
            # thread, with the reopen config's fields. Both sides reopen with a query-only
            # embedder and a token no persisted text carries: only persisted vectors can answer.
            with project(REOPEN_SOURCE) as root:
                self.stage = "oracle"
                expected = asyncio.run(native_reopen(root / "native.sqlite3", fields))
                self.assertEqual([row["key"] for row in expected["rows"]], ["north", "diagonal", "south"])
                for row, score in zip(expected["rows"], (1.0, 0.6, -1.0), strict=True):
                    self.assertAlmostEqual(row["score"], score, places=5)
                with S.child(root) as runtime:
                    self.indexed_ready(runtime, root)
                    self.stage = "run"
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    self.assertEqual(len(self.terminal(frames)["output"]["rows"]), 3)
                (root / "fixture_embed.py").write_text(QUERY_EMBED_SOURCE, encoding="utf-8")
                (root / "langgraph.json").write_text(json.dumps({
                    "graphs": GRAPHS, "store": {"index": {**INDEX, "fields": list(fields)}}
                }), encoding="utf-8")
                with S.child(root) as runtime:
                    self.stage = "reopen-describe"
                    self.assert_chosen_ready(self.describe_entries(runtime))
                    self.stage = "reopen-run"
                    status, frames = request(runtime, "reopened", write=False, query=QUERY_TOKEN)
                    self.assertEqual(status, 200)
                    actual = self.terminal(frames)["output"]
                self.stage = "reopen-result"
                self.assertEqual(actual["query"], QUERY_TOKEN)
                self.assertEqual((expected["backend"], actual["backend"]), ("AsyncSqliteStore", BACKEND))
                self.assertEqual([row["key"] for row in actual["rows"]], [row["key"] for row in expected["rows"]])
                for row, oracle in zip(actual["rows"], expected["rows"], strict=True):
                    self.assertIsInstance(row["score"], (int, float))
                    self.assertAlmostEqual(row["score"], oracle["score"], places=5)
                if fresh_write:
                    # Same changed fields and database. The new item ranks first only if the
                    # store indexes its decoy value; the next two hits are persisted vectors.
                    (root / "fixture_embed.py").write_text(FRESH_EMBED_SOURCE, encoding="utf-8")
                    with S.child(root) as runtime:
                        self.stage = "reopen-describe"
                        self.assert_chosen_ready(self.describe_entries(runtime))
                        self.stage = "reopen-run"
                        status, frames = request(runtime, "fresh-write", write=False, fresh=True, query="fresh query")
                        self.assertEqual(status, 200)
                        rows = self.terminal(frames)["output"]["rows"]
                        self.stage = "reopen-result"
                        self.assertEqual([row["key"] for row in rows], ["fresh", "south", "north"])
                        for row, score in zip(rows, (1.0, 0.8, -0.8), strict=True):
                            self.assertAlmostEqual(row["score"], score, places=5)

        def shadowed(self, competitor, embed, initializer=None):
            # Separate traps: the shadowing competitor, the selected embed file, the selected
            # graph and any valid parent initializer above the refused leaf all stay unexecuted
            # through the complete refusal sequence.
            roles = {"competitor": competitor, "embed": {embed.split(":")[0][2:]: EMBED_SOURCE},
                     "graph": {"selected.py": SOURCE}, "initializer": initializer or {}}
            with project() as root:
                markers = {role: root / (role + "-imported") for role in roles}
                for role, files in roles.items():
                    trap = f"from pathlib import Path\nPath({str(markers[role])!r}).write_text('bad')\n"
                    for relative, text in files.items():
                        (root / relative).parent.mkdir(parents=True, exist_ok=True)
                        (root / relative).write_text(trap + text, encoding="utf-8")
                (root / "langgraph.json").write_text(json.dumps({
                    "graphs": GRAPHS, "store": {"index": {**INDEX, "embed": embed}}
                }), encoding="utf-8")
                self.stage = "refusal"
                with S.child(root) as runtime:
                    self.failure(runtime)
                for role, marker in markers.items():
                    self.assertFalse(marker.exists(), role + " executed during the refusal")

        def refused(self, kind):
            with S.project() as outside, project() as root:
                graph_marker = root / "graph-imported"
                embed_marker = outside / "embed-imported"
                trap = f"from pathlib import Path\nPath({str(embed_marker)!r}).write_text('bad')\n" + EMBED_SOURCE
                external = outside / "outside_embed.py"
                external.write_text(trap, encoding="utf-8")
                (root / "selected.py").write_text(
                    f"from pathlib import Path\nPath({str(graph_marker)!r}).write_text('bad')\n" + SOURCE,
                    encoding="utf-8")
                if kind == "symlink":
                    (root / "linked_embed.py").symlink_to(external)
                    embed = "./linked_embed.py:embed"
                elif kind == "absolute":
                    embed = str(external) + ":embed"
                else:
                    embed = "./" + os.path.relpath(external, root) + ":embed"
                (root / "langgraph.json").write_text(json.dumps({
                    "graphs": GRAPHS, "store": {"index": {**INDEX, "embed": embed}}
                }), encoding="utf-8")
                self.stage = "refusal"
                with S.child(root) as runtime:
                    # Force discovery before checking either import side effect.
                    status, _ = runtime.get("describe")
                    self.assertEqual(status, 200)
                    self.assertFalse(graph_marker.exists(), "unsafe index must fail before graph import")
                    self.assertFalse(embed_marker.exists(), "unsafe embed must never execute")
                    self.failure(runtime)
                self.assertFalse(graph_marker.exists(), "graph executed during the refusal")
                self.assertFalse(embed_marker.exists(), "embedder executed during the refusal")

        def refused_selector(self, embed, relative, raw=None, selected_source=EMBED_SOURCE):
            # Studio refuses the same selectors (config.test.ts; the shared corpus in
            # foreign-sources.test.ts); neither side may execute them.
            with project() as root:
                marker = root / "selector-imported"
                trap = f"from pathlib import Path\nPath({str(marker)!r}).write_text('bad')\n"
                # Every file the config names is present and trapped: only validation can refuse it.
                # A ../ path names a file outside the root: it is written there (the trap is where the config points) and removed after.
                outside = []
                try:
                    for name, text in (("selected.py", SOURCE), ("fixture_embed.py", EMBED_SOURCE), (relative, selected_source)):
                        (root / name).parent.mkdir(parents=True, exist_ok=True)
                        (root / name).write_text(trap + text, encoding="utf-8")
                        if not (root / name).resolve().is_relative_to(root.resolve()):
                            outside.append((root / name).resolve())
                    (root / "langgraph.json").write_text(raw if raw is not None else json.dumps({
                        "graphs": GRAPHS, "store": {"index": {**INDEX, "embed": embed}}
                    }), encoding="utf-8")
                    self.stage = "refusal"
                    with S.child(root) as runtime:
                        status, _ = runtime.get("describe")
                        self.assertEqual(status, 200)
                        self.failure(runtime)
                    self.assertFalse(marker.exists(), "selector executed during the refusal")
                finally:
                    for path in outside:
                        path.unlink(missing_ok=True)

        def refused_corpus(self, case_id):
            raw = corpus_config(case_id)
            embed = json.loads(raw)["store"]["index"]["embed"]
            self.refused_selector(embed, embed.split(":")[0][2:], raw)

        def nested(self, package, folder="vectors"):
            # Regression control for the pre-import resolution check: nested local selectors still
            # load. The root fixture_embed.py raises on import, so a basename loader cannot pass.
            embed = "./" + folder + "/fixture_embed.py:embed"
            with project(index={**INDEX, "embed": embed}, embed_source=ROOT_EMBED_TRAP) as root:
                (root / folder).mkdir(parents=True)
                (root / folder / "fixture_embed.py").write_text(EMBED_SOURCE, encoding="utf-8")
                if package:
                    (root / folder / "__init__.py").write_text("", encoding="utf-8")
                with S.child(root) as runtime:
                    self.indexed_ready(runtime, root)
                    self.stage = "run"
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    rows = self.terminal(frames)["output"]["rows"]
                    self.stage = "result"
                    self.assertEqual([row["key"] for row in rows], ["north", "diagonal", "south"])

    class StoreIndexBaseline(Staged):
        def test_independent_native_sdk_oracle_ranks_with_scores(self):
            with S.project() as root:
                self.stage = "oracle"
                result = asyncio.run(native_turn(root / "native.sqlite3"))
                self.assertEqual(result["backend"], "AsyncSqliteStore")
                self.assertEqual([row["key"] for row in result["rows"]], ["north", "diagonal", "south"])
                for row, score in zip(result["rows"], (1.0, 0.6, -1.0), strict=True):
                    self.assertAlmostEqual(row["score"], score, places=5)

        def test_embed_local_path_unchanged(self):
            """EMBED-LOCAL-PATH-UNCHANGED: the ./file.py:function form gives the same ranked rows and scores as before."""
            with project() as root:
                self.stage = "oracle"
                expected = asyncio.run(native_turn(root / "native.sqlite3"))
                with S.child(root) as runtime:
                    self.indexed_ready(runtime, root)
                    self.stage = "run"
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    actual = self.terminal(frames)["output"]
                self.stage = "result"
                rows = lambda output: json.dumps([[row["key"], round(row["score"], 6)] for row in output["rows"]])
                self.assertEqual(rows(actual), rows(expected))
                self.assertEqual(rows(actual), '[["north", 1.0], ["diagonal", 0.6], ["south", -1.0]]')

        def test_no_index_retains_native_unscored_store_behavior(self):
            with project(index=None) as root:
                # No index must not even import an otherwise available embed module.
                marker = root / "embed-imported"
                (root / "fixture_embed.py").write_text(
                    f"from pathlib import Path\nPath({str(marker)!r}).write_text('bad')\nraise RuntimeError('unused embed')\n",
                    encoding="utf-8")
                self.stage = "oracle"
                expected = asyncio.run(native_turn(root / "native.sqlite3", indexed=False))
                if P.is_pg():
                    # Native Postgres-backed LangGraph (AsyncPostgresStore) lists an unscored search newest-first
                    # (ORDER BY updated_at DESC), SQLite oldest-first; proven by /tmp/oracles/pg_unindexed_order_oracle.py,
                    # which prints rows diagonal, north, south (writes were south, north, diagonal), score None.
                    expected = {"query": "north", "backend": "AsyncPostgresStore",
                                "rows": [{"key": key, "score": None} for key in ("diagonal", "north", "south")]}
                with S.child(root) as runtime:
                    self.stage = "describe"
                    self.assert_chosen_ready(self.describe_entries(runtime))
                    self.stage = "run"
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    self.stage = "result"
                    self.assertEqual(expected["backend"], "AsyncPostgresStore" if P.is_pg() else "AsyncSqliteStore")
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": {**expected, "backend": BACKEND}})
                self.assertTrue(all(row["score"] is None for row in expected["rows"]))
                self.assertFalse(marker.exists())

        def test_selected_graph_can_append_and_insert_unrelated_import_hooks(self):
            # Neither plugin alias has a matching file; each import needs its own registered finder.
            registration = '''import importlib.util
import sys
from pathlib import Path

class PluginFinder:
    def __init__(self, alias):
        self.alias = alias

    def find_spec(self, fullname, path, target=None):
        if fullname == self.alias:
            return importlib.util.spec_from_file_location(fullname, Path(__file__).with_name("plugin_value.py"))
        return None

sys.meta_path.append(PluginFinder("omega_fixture_appended"))
sys.meta_path.insert(0, PluginFinder("omega_fixture_inserted"))
from omega_fixture_appended import VALUE
from omega_fixture_inserted import VALUE as INSERTED_VALUE
'''
            with project(registration + SOURCE, index=None) as root:
                (root / "plugin_value.py").write_text("VALUE = 'north'\n", encoding="utf-8")
                with S.child(root) as runtime:
                    self.stage = "readiness"
                    self.assert_chosen_ready(self.describe_entries(runtime))
                    self.stage = "run"
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"]["query"], "north")

        def test_first_run_resolves_finder_registered_through_preloaded_meta_path(self):
            dependency = '''from sys import meta_path as saved_finders
from importlib.util import spec_from_file_location
from pathlib import Path

class PluginFinder:
    def find_spec(self, fullname, path, target=None):
        if fullname == "omega_fixture_retained_alias":
            return spec_from_file_location(fullname, Path(__file__).with_name("plugin_value.py"))

def register():
    saved_finders.append(PluginFinder())
'''
            graph = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from fixture_plugins import register

register()  # Selected-module import, while the discovery guard is active.

class State(TypedDict):
    query: str

def resolve(state):
    from omega_fixture_retained_alias import VALUE
    return {"query": VALUE}

builder = StateGraph(State)
builder.add_node("resolve", resolve)
builder.add_edge(START, "resolve")
builder.add_edge("resolve", END)
agent = builder.compile()
'''
            # -I omits the script directory. Add it only for the preload, then hand
            # off to the original hash-bound child launcher with its arguments intact.
            launcher = S.HARNESS.FIXTURE / "runtime_child.py"
            preload = f'''import runpy
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
import fixture_plugins
sys.path.pop(0)
runpy.run_path({str(launcher)!r}, run_name="__main__")
'''
            with S.project(graph, graphs=GRAPHS, extras={"runtime_child.py": preload,
                           "fixture_plugins.py": dependency, "plugin_value.py": "VALUE = 'finder resolved'\n"}) as root:
                with patch.object(S.HARNESS, "FIXTURE", root), S.child(root) as runtime:
                    self.stage = "readiness"
                    self.assert_chosen_ready(self.describe_entries(runtime))
                    self.stage = "run"
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    final = self.terminal(frames)
                    self.stage = "result"
                    self.assertEqual(final["output"], {"query": "finder resolved"})

        def test_selected_parent_inserting_a_front_finder_keeps_the_guard_first(self):
            # The selected parent registers a finder at index 0 before its selected child is imported.
            # Only the guard may consult it about the child; it must still serve its alias after discovery.
            parent = '''import importlib.util
import sys
from pathlib import Path

QUERIES = []

class FrontFinder:
    def find_spec(self, fullname, path, target=None):
        if fullname == "omega_fixture_front_alias":
            return importlib.util.spec_from_file_location(fullname, Path(__file__).parents[1] / "plugin_value.py")
        if fullname == "plugins.selected":
            frame, guarded = sys._getframe(1), False
            while frame is not None and not guarded:
                guarded = frame.f_code.co_name == "_resolve" and frame.f_code.co_filename.endswith("registry.py")
                frame = frame.f_back
            QUERIES.append(guarded)
        return None

sys.meta_path.insert(0, FrontFinder())
'''
            graph = '''import sys
from typing import TypedDict
from langgraph.graph import StateGraph, START, END
import plugins

class State(TypedDict):
    query: str
    guarded: bool
    registered: bool

def resolve(state):
    from omega_fixture_front_alias import VALUE
    return {"query": VALUE, "guarded": bool(plugins.QUERIES) and all(plugins.QUERIES),
            "registered": type(sys.meta_path) is list and
                          any(type(finder) is plugins.FrontFinder for finder in sys.meta_path)}

builder = StateGraph(State)
builder.add_node("resolve", resolve)
builder.add_edge(START, "resolve")
builder.add_edge("resolve", END)
agent = builder.compile()
'''
            with S.project("", graphs={"chosen": "./plugins/selected.py:agent"}, extras={
                    "plugins/__init__.py": parent, "plugins/selected.py": graph,
                    "plugin_value.py": "VALUE = 'front resolved'\n"}) as root:
                with S.child(root) as runtime:
                    self.stage = "readiness"
                    self.assert_chosen_ready(self.describe_entries(runtime))
                    self.stage = "run"
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    final = self.terminal(frames)
                    self.stage = "result"
                    self.assertEqual(final["output"], {"query": "front resolved", "guarded": True, "registered": True})

    class StoreIndexFeature(Staged):
        def test_async_injected_store_asearch_honors_local_embed_dims_and_fields(self):
            self.ranked(SOURCE)

        def test_sync_get_store_search_matches_native_semantic_ranking(self):
            self.ranked(SYNC_SOURCE)

        def test_omitted_fields_embed_the_whole_document_like_native(self):
            # README: fields default to the whole document; the fixture embedder raises otherwise.
            # The bare query token matches no stored label, so a field-only embed cannot pass.
            index = {key: value for key, value in INDEX.items() if key != "fields"}
            self.ranked(SOURCE, index, embed_source=WHOLE_EMBED_SOURCE, whole=True, query=QUERY_TOKEN)

        def test_integral_float_dims_is_admitted_like_studio(self):
            # Raw "dims":2.0 from the shared corpus; Studio's JSON.parse admits it as safe integer 2.
            self.ranked(SOURCE, raw=corpus_config("dims-2.0"))

        def test_integral_exponent_dims_is_admitted_like_studio(self):
            self.ranked(SOURCE, raw=corpus_config("dims-2e0"))

        def test_embed_provider_string_runs(self):
            """EMBED-PROVIDER-STRING-RUNS: "openai:fake-model" resolves to the project's langchain_openai when the Store opens."""
            with provider_project() as root, fake_embed_key(), S.child(root) as runtime:
                output = self.provider_run(runtime)
                self.assertEqual(output["backend"], BACKEND)
                self.assertEqual([row["key"] for row in output["rows"]], ["north", "diagonal", "south"])
                for row, score in zip(output["rows"], (1.0, 0.6, -1.0), strict=True):
                    self.assertAlmostEqual(row["score"], score, places=5)
                self.assertEqual(output["models"], ["fake-model"])

        def test_embed_provider_native_oracle(self):
            """EMBED-PROVIDER-NATIVE-ORACLE: a plain native store with the same index ranks and scores as the bridge does."""
            with provider_project() as root:
                self.stage = "oracle"
                with native_fake_openai() as native:
                    expected = asyncio.run(native_turn(root / "native.sqlite3", embed="openai:fake-model"))
                    self.assertEqual(native.MODELS, ["fake-model"])
                self.assertEqual([row["key"] for row in expected["rows"]], ["north", "diagonal", "south"])
                with fake_embed_key(), S.child(root) as runtime:
                    output = self.provider_run(runtime)
                self.assertEqual((expected["backend"], output["backend"]), ("AsyncSqliteStore", BACKEND))
                self.assertEqual([row["key"] for row in output["rows"]], [row["key"] for row in expected["rows"]])
                for row, oracle in zip(output["rows"], expected["rows"], strict=True):
                    self.assertAlmostEqual(row["score"], oracle["score"], places=5)

        def test_embed_provider_http_semantic(self):
            """EMBED-PROVIDER-HTTP-SEMANTIC: the HTTP store search with a query is semantic and ranks like the native store."""
            with provider_project() as root, fake_embed_key(), S.child(root) as runtime:
                self.provider_ready(runtime)
                self.stage = "run"
                for label in ("south", "north", "diagonal"):
                    status, _ = store_op(runtime, "put", namespace=["vectors"], key=label, value={"text": label})
                    self.assertEqual(status, 200)
                status, body = store_op(runtime, "search", namespacePrefix=["vectors"], query="north", limit=3, offset=0)
                self.stage = "result"
                self.assertEqual(status, 200)
                result = body["result"]
                self.assertEqual(result["mode"], "semantic")
                self.assertEqual([item["key"] for item in result["items"]], ["north", "diagonal", "south"])
                for item, score in zip(result["items"], (1.0, 0.6, -1.0), strict=True):
                    self.assertAlmostEqual(item["score"], score, places=5)

        def test_embed_provider_missing_key_fails_run_not_catalog(self):
            """EMBED-PROVIDER-MISSING-KEY-FAILS-RUN-NOT-CATALOG: without FAKE_EMBED_KEY every entry is still listed; the run that opens the Store errors."""
            graphs = {"chosen": "./selected.py:agent", "second": "./second.py:agent"}
            with provider_project(graphs=graphs) as root, S.child(root) as runtime:
                entries = self.provider_ready(runtime)
                self.assertEqual(sorted(entry["id"] for entry in entries), ["chosen", "second"])
                for entry in entries:
                    self.assertNotIn("loadError", entry)
                    self.assertEqual(entry["state"], "native")
                self.stage = "run"
                status, frames = request(runtime)
                self.assertEqual(status, 200)
                self.stage = "result"
                # The adapter's own failure frame, naming the error's class and secret-masked message; no node ran.
                terminal = self.terminal(frames, "error")
                self.assertEqual(terminal["code"], "adapter_failed")
                self.assertTrue(terminal["message"].startswith("Adapter execution failed: "), terminal["message"])
                self.assertEqual([frame for frame in frames if frame["kind"] == "update"], [])
                # The catalog is unchanged after the failed run.
                self.assertEqual(sorted(entry["id"] for entry in self.describe_entries(runtime)), ["chosen", "second"])

        def accepted_catalog(self, table="_BUILTIN_PROVIDERS", venv=False):
            """selected_catalog in this process, with a stub langchain found first; the answer, or the refusal's text."""
            with provider_project() as root:
                parent = root / ".venv/lib/python3.12/site-packages" if venv else root.parent / (root.name + "-langchain-parent")
                self.stage = "result"
                try:
                    with stub_langchain(parent, table, interpreter_site=venv):
                        with patch.object(sys, "path", [str(root), *sys.path]):
                            try:
                                adapter = importlib.import_module("omega_bridge.adapters.langgraph")
                                return S.REGISTRY.selected_catalog(root.resolve(), root / "langgraph.json", [adapter])
                            except ValueError as error:
                                return str(error)
                finally:
                    if not venv:
                        shutil.rmtree(parent, ignore_errors=True)

        def test_embed_provider_langchain_in_project_venv_accepted(self):
            """EMBED-VENV-IN-PROJECT-ACCEPTED: a langchain installed in <root>/.venv/.../site-packages, the interpreter's own, is not a shadow."""
            answer = self.accepted_catalog(venv=True)
            self.assertNotIsInstance(answer, str, "a provider-string embed was refused: " + str(answer))

        def test_embed_provider_table_renamed_accepted(self):
            """EMBED-TABLE-RENAMED-ACCEPTED: a langchain release that names its provider table _SUPPORTED_PROVIDERS is read."""
            answer = self.accepted_catalog(table="_SUPPORTED_PROVIDERS")
            self.assertNotIsInstance(answer, str, "a provider-string embed was refused: " + str(answer))

        def test_embed_path_without_dot_slash_is_normalised(self):
            """EMBED-PATH-NORMALISED: "fixture_embed.py:embed" is "./fixture_embed.py:embed", as langgraph-cli reads it."""
            self.ranked(SOURCE, {**INDEX, "embed": "fixture_embed.py:embed"})

        def test_nested_namespace_embed_selector_still_loads(self):
            self.nested(False)

        def test_nested_package_embed_selector_still_loads(self):
            self.nested(True)

        def test_two_level_namespace_embed_selector_still_loads(self):
            # outer.vectors is a namespace below an unimported namespace parent.
            self.nested(False, "outer/vectors")

        def test_reopened_store_answers_query_from_persisted_items(self):
            self.reopened(("text",))

        def test_changed_fields_on_reopen_do_not_reembed_persisted_items(self):
            # Control: like native, a fields change applies to new writes only. Re-embedding the
            # persisted "decoy" values would raise in the fixture embedder.
            self.reopened(("decoy",), fresh_write=True)

    class StoreIndexRefusal(Staged):
        def test_embed_provider_refused_forms(self):
            """EMBED-PROVIDER-REFUSED-FORMS: malformed or unlisted provider strings and a ../ path refuse before any import."""
            for embed, relative in (("openai:", "langchain_openai/__init__.py"), ("nosuch:model", "nosuch/__init__.py"),
                                    ("OpenAI:x", "langchain_openai/__init__.py"),
                                    ("openai:fake model", "langchain_openai/__init__.py"),
                                    ("openai:fake\tmodel", "langchain_openai/__init__.py"),
                                    (" openai:x", "langchain_openai/__init__.py"), ("../x.py:f", "../x.py")):
                with self.subTest(embed=embed):
                    self.refused_selector(embed, relative)

        def test_embed_provider_langchain_shadow_not_executed(self):
            """EMBED-PROVIDER-LANGCHAIN-SHADOW-NOT-EXECUTED: a project directory named langchain does not run while a provider string is validated."""
            # In process, as the attribution check above: the harness child preloads langchain for its model stand-in,
            # so a real child would never meet the shadow. The project root leads sys.path, as the bridge's bootstrap puts it.
            with provider_project() as root:
                marker = root / "langchain-imported"
                trap = f"from pathlib import Path\nPath({str(marker)!r}).write_text('bad')\n"
                for relative in ("langchain/__init__.py", "langchain/embeddings/__init__.py", "langchain/embeddings/base.py"):
                    (root / relative).parent.mkdir(parents=True, exist_ok=True)
                    (root / relative).write_text(trap, encoding="utf-8")
                self.stage = "refusal"
                held = {name: module for name, module in sys.modules.items() if name == "langchain" or name.startswith("langchain.")}
                for name in held:
                    del sys.modules[name]
                try:
                    with patch.object(sys, "path", [str(root), *sys.path]):
                        with self.assertRaises(ValueError) as caught:
                            S.REGISTRY.selected_catalog(root.resolve(), root / "langgraph.json", [])
                finally:
                    for name in [name for name in sys.modules if name == "langchain" or name.startswith("langchain.")]:
                        del sys.modules[name]
                    sys.modules.update(held)
                self.assertFalse(marker.exists(), "the shadowing langchain executed during validation")
                self.assertEqual(str(caught.exception), MISSING_LANGCHAIN)

        def refused_catalog(self, parent_of, table="_BUILTIN_PROVIDERS"):
            """selected_catalog in this process, with a stub langchain at parent_of(root): the refusal's text."""
            with provider_project() as root:
                self.stage = "refusal"
                parent = parent_of(root)
                with stub_langchain(parent, table):
                    with patch.object(sys, "path", [str(root), *sys.path]):
                        with self.assertRaises(ValueError) as caught:
                            S.REGISTRY.selected_catalog(root.resolve(), root / "langgraph.json", [])
                return str(caught.exception)

        def test_embed_provider_root_shadow_still_refused(self):
            """EMBED-ROOT-SHADOW-STILL-REFUSED: a langchain package directly in the project root is a shadow even when it looks complete."""
            self.assertEqual(self.refused_catalog(lambda root: root), MISSING_LANGCHAIN)

        def test_embed_provider_table_missing_named(self):
            """EMBED-TABLE-MISSING-NAMED: a langchain with neither provider table is an unsupported release, not a missing package."""
            parents = []

            def parent_of(root):
                parents.append(root.parent / (root.name + "-langchain-parent"))
                return parents[0]
            try:
                self.assertEqual(self.refused_catalog(parent_of, table=None), UNSUPPORTED_LANGCHAIN)
            finally:
                for parent in parents:
                    shutil.rmtree(parent, ignore_errors=True)

        def test_shadowing_package_for_selected_embed_file_refused_before_execution(self):
            # fixture_embed/ (a package) wins the import name over the selected ./fixture_embed.py.
            self.shadowed({"fixture_embed/__init__.py": EMBED_SOURCE}, INDEX["embed"])

        def test_shadowing_module_for_selected_embed_parent_refused_before_execution(self):
            # vectors.py wins the import name over the selected file's namespace directory vectors/.
            self.shadowed({"vectors.py": ""}, "./vectors/fixture_embed.py:embed")

        def test_valid_parent_initializer_above_shadowed_embed_leaf_never_executes(self):
            # vectors/fixture_embed/ (a package) wins over the selected vectors/fixture_embed.py.
            # The valid regular parent re-exports it, so resolving the leaf by importing the
            # parent would run both the initializer and the competitor before the refusal.
            self.shadowed({"vectors/fixture_embed/__init__.py": EMBED_SOURCE}, "./vectors/fixture_embed.py:embed",
                          {"vectors/__init__.py": "from .fixture_embed import embed\n"})

        def test_parent_traversal_embed_refused_before_project_import(self):
            self.refused("relative")

        def test_absolute_outside_embed_refused_before_project_import(self):
            self.refused("absolute")

        def test_symlink_outside_embed_refused_before_project_import(self):
            self.refused("symlink")

        def test_python_keyword_embed_module_refused_without_import(self):
            self.refused_corpus("keyword-module")

        def test_python_keyword_embed_package_refused_without_import(self):
            self.refused_corpus("keyword-package")

        def test_python_keyword_embed_export_refused_without_import(self):
            self.refused_corpus("keyword-export")

        def test_python_constant_embed_export_refused_without_import(self):
            self.refused_corpus("keyword-constant-export")

        def test_fractional_dims_refused_without_import(self):
            self.refused_corpus("dims-1.5")

        def test_boolean_dims_refused_without_import(self):
            self.refused_corpus("dims-true")

        def test_extra_store_key_refused_without_import(self):
            self.refused_corpus("extra-store-key")

        def test_extra_index_key_refused_without_import(self):
            self.refused_corpus("extra-index-key")

        def test_dotted_embed_selector_refused_without_import(self):
            # Graph selectors accept dotted refs (the minimal template); the embed selector stays
            # path-only ("./file.py:fn"), so a dotted embed is refused before anything imports.
            self.refused_selector("fixture_embed:embed", "fixture_embed.py")

        def test_cached_module_name_conflict_refused_without_import(self):
            # The child has already imported stdlib json: the cache entry is not ./json.py. The
            # cached module exports a callable dumps, and ./json.py is a valid same-name embedder,
            # so only the provenance check refuses; the trapped graph proves it precedes discovery.
            self.refused_selector("./json.py:dumps", "json.py",
                                  selected_source=EMBED_SOURCE.replace("def embed(", "def dumps("))

        def test_configured_index_serves_an_own_store_graph_from_the_indexed_deployment_store(self):
            # #7828 flips "does not replace existing user store": native replaces a compiled store with the deployment store.
            with project(OWN_SOURCE) as root, S.child(root) as runtime:
                self.indexed_ready(runtime, root)
                self.stage = "run"
                status, frames = request(runtime)
                self.assertEqual(status, 200)
                output = self.terminal(frames)["output"]
                self.stage = "result"
                self.assertEqual(output["backend"], BACKEND)
                self.assertEqual([row["key"] for row in output["rows"]], ["north", "diagonal", "south"])
                self.assertTrue(all(row["score"] is not None for row in output["rows"]))
                if P.is_pg():
                    with P.sync_conn(root / ".data") as connection:
                        self.assertTrue(P._present(connection, "store"))
                else:
                    self.assertTrue((root / ".data" / "store" / "store.sqlite3").is_file())

    return StoreIndexBaseline, StoreIndexFeature, StoreIndexRefusal, StagedResult


def main():
    global S, CORPUS
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "baseline", "red", "fix-only", "controls"), default="all")
    # With --expect, exit 0 only if every case has that mode's outcome (RED stage included).
    parser.add_argument("--expect", choices=("baseline", "fixed"))
    args = parser.parse_args()
    if 'if state.get("write", True)' not in REOPEN_SOURCE or "    write: bool\n" not in REOPEN_SOURCE:
        raise RuntimeError("reopen_source_fixture_failed")
    CORPUS = json.loads(CORPUS_FILE.read_text(encoding="utf-8"))
    if (CORPUS.get("schema") != "langgraph-store-index-corpus/1"
            or tuple(case["id"] for case in CORPUS["cases"]) != CORPUS_IDS
            or '"dims":2.0,' not in corpus_config("dims-2.0") or '"dims":2e0,' not in corpus_config("dims-2e0")):
        raise RuntimeError("store_index_corpus_binding_failed")
    artifacts = Path(__file__).resolve().parents[3] / ".omega" / "store-index-tests"
    artifacts.mkdir(parents=True, exist_ok=True)
    tempfile.tempdir = str(artifacts)
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_store_index_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    baseline, red, fix_only, Result = cases()
    methods = [name for cls in (baseline, red, fix_only) for name in sorted(vars(cls)) if name.startswith("test_")]
    if sorted(methods) != sorted(EXPECTED) or len(set(methods)) != len(methods):
        raise RuntimeError("expected_outcome_table_mismatch")
    classes = {"baseline": (baseline,), "red": (red,), "fix-only": (fix_only,), "controls": (baseline, fix_only),
               "all": (baseline, red, fix_only)}[args.suite]
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, oracle = Result(), {}, {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            with S.project() as root:
                oracle = asyncio.run(native_turn(root / "native-preflight.sqlite3"))
            if ([row["key"] for row in oracle["rows"]] != ["north", "diagonal", "south"]
                    or any(abs(row["score"] - score) > 1e-5 for row, score in zip(oracle["rows"], (1.0, 0.6, -1.0), strict=True))):
                raise RuntimeError("native_store_index_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    outcomes = {row["id"]: row["status"] + (":" + row["stage"] if "stage" in row else "") for row in result.rows}
    expected = {cls.__name__ + "." + name: {"baseline": EXPECTED[name], "fixed": "PASS"} for cls, name in selected}
    matches = {mode: valid and all(outcomes.get(case) == want[mode] for case, want in expected.items())
               for mode in ("baseline", "fixed")}
    record = {"schema": "langgraph-store-index-tests/1", "cases": result.rows, "suite": args.suite,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "corpus_sha256": S.digest(CORPUS_FILE),
              "selection_helper_sha256": SELECTION_SHA256, "native_store_index_oracle": oracle,
              "expected": expected, "matches_expected": matches,
              "baseline_red_evidence": matches["baseline"] and any(
                  want["baseline"].startswith("RED:") for want in expected.values()),
              "scope": "installed Python child; deterministic real SDK; no Studio or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows):
        return 2
    if args.expect is not None:
        return 0 if matches[args.expect] else 1
    return 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR store_index_fixture", flush=True)
        raise SystemExit(2)
