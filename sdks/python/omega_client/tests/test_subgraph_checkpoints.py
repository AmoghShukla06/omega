"""A subgraph's checkpoints by checkpoint_ns (get_state, get_history, update_state), using deterministic loopback HTTP, not a live agent."""
import argparse
import asyncio
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_subgraph_checkpoint_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply
THREAD = _helpers.BASE_PATH + "/studio/v1/threads/t%201"
STATE = {"threadId": "t 1", "runId": "child-run", "checkpointNs": "mid", "state": None}
PAGE = {"order": "newest_first", "items": [], "before": None}
WRITTEN = {"run": {"id": "r2"}, "plan": {}, "state": {}}
VALUES = {"answer": "edited"}


class SubgraphCheckpointContracts(_helpers.RemoteClientTests):
    def calls(self, server):
        return [(call["method"], call["path"], call["body"]) for call in server.calls]

    def test_get_state_sends_the_namespace_with_or_without_an_id(self):
        server = self.fixture(responder=lambda call: json_reply(STATE))
        threads = self.client(server).threads
        threads.get_state("t 1", checkpoint={"checkpoint_id": "c/1", "checkpoint_ns": "mid"})
        threads.get_state("t 1", checkpoint={"checkpoint_ns": "mid:mid"}, subgraphs=True)
        threads.get_state("t 1", checkpoint={"checkpoint_id": "c/1", "checkpoint_ns": ""})
        self.assertEqual([(m, p) for m, p, _ in self.calls(server)], [
            ("GET", THREAD + "/state?checkpointId=c%2F1&checkpointNs=mid"),
            ("GET", THREAD + "/state?checkpointNs=mid%3Amid&subgraphs=true"),
            ("GET", THREAD + "/state?checkpointId=c%2F1"),
        ])

    def test_get_history_lists_a_namespace(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        threads = self.client(server).threads
        threads.get_history("t 1", checkpoint={"checkpoint_id": "c/1", "checkpoint_ns": "mid"}, limit=5)
        threads.get_history("t 1", checkpoint={"checkpoint_ns": "mid"})
        # The next page of a namespace: before with a namespace-only selector, as the JavaScript client sends it.
        threads.get_history("t 1", checkpoint={"checkpoint_ns": "mid"}, before="c/0")
        self.assertEqual([(m, p) for m, p, _ in self.calls(server)], [
            ("GET", THREAD + "/history?limit=5&checkpoint=c%2F1&checkpointNs=mid"),
            ("GET", THREAD + "/history?checkpointNs=mid"),
            ("GET", THREAD + "/history?before=c%2F0&checkpointNs=mid"),
        ])
        with self.assertRaises(ValueError):
            threads.get_history("t 1", checkpoint={"checkpoint_id": "c/1", "checkpoint_ns": "mid"}, before="c/0")

    def test_update_state_writes_into_the_namespace(self):
        server = self.fixture(responder=lambda call: json_reply(WRITTEN, 201))
        threads = self.client(server).threads
        threads.update_state("t 1", VALUES, checkpoint={"checkpoint_id": "c/1", "checkpoint_ns": "mid"}, as_node="in")
        self.assertEqual(self.calls(server), [
            ("POST", THREAD + "/state", {"values": VALUES, "asNode": "in", "checkpointId": "c/1", "checkpointNs": "mid"})])

    def test_update_state_sends_a_namespace_with_no_checkpoint_id(self):
        server = self.fixture(responder=lambda call: json_reply(WRITTEN, 201))
        threads = self.client(server).threads
        threads.update_state("t 1", VALUES, checkpoint={"checkpoint_ns": "mid"}, as_node="in")
        threads.update_state("t 1", VALUES, checkpoint={"checkpoint_ns": "mid"})
        self.assertEqual(self.calls(server), [
            ("POST", THREAD + "/state", {"values": VALUES, "asNode": "in", "checkpointNs": "mid"}),
            ("POST", THREAD + "/state", {"values": VALUES, "checkpointNs": "mid"})])

    def test_bad_namespaces_fail_before_dispatch(self):
        server = self.fixture()
        threads = self.client(server).threads
        for call in (
            lambda: threads.get_state("t 1", checkpoint={"checkpoint_ns": 1}),
            lambda: threads.get_history("t 1", checkpoint={"checkpoint_ns": "  "}),
            lambda: threads.update_state("t 1", VALUES, checkpoint={"checkpoint_ns": ""}),
            lambda: threads.get_state("t 1", checkpoint={}),
        ):
            with self.assertRaises((TypeError, ValueError)):
                call()
        self.assertEqual(server.calls, [])

    def test_get_history_preserves_checkpoint_ns_on_items(self):
        page = {
            "order": "newest_first",
            "items": [
                {
                    "threadId": "t 1",
                    "checkpointNs": "mid:leaf",
                    "checkpoint": {"id": "c/2", "state": {"step": 2}, "nextNodeIds": [], "createdAt": "2026-12-15T10:00:02Z"},
                    "metadata": {"source": "loop"},
                },
                {
                    "threadId": "t 1",
                    "checkpointNs": "mid:leaf",
                    "checkpoint": {"id": "c/1", "state": {"step": 1}, "nextNodeIds": ["next"], "createdAt": "2026-12-15T10:00:01Z"},
                    "metadata": {},
                },
            ],
            "before": None,
        }
        server = self.fixture(responder=lambda call: json_reply(page))
        history = self.client(server).threads.get_history("t 1", checkpoint={"checkpoint_ns": "mid:leaf"})
        self.assertEqual(len(history), 2)
        self.assertEqual(history[0]["checkpoint"]["checkpoint_ns"], "mid:leaf")
        self.assertEqual(history[0]["checkpoint"]["checkpoint_id"], "c/2")
        self.assertEqual(history[0]["parent_checkpoint"]["checkpoint_ns"], "mid:leaf")
        self.assertEqual(history[0]["parent_checkpoint"]["checkpoint_id"], "c/1")
        self.assertEqual(history[1]["checkpoint"]["checkpoint_ns"], "mid:leaf")
        self.assertIsNone(history[1]["parent_checkpoint"])

    def test_get_history_pages_namespaced_history_with_before_checkpoint(self):
        page = {
            "order": "newest_first",
            "items": [
                {
                    "threadId": "t 1",
                    "checkpointNs": "mid:leaf",
                    "checkpoint": {"id": "c/2", "state": {"step": 2}, "nextNodeIds": [], "createdAt": "2026-12-15T10:00:02Z"},
                    "metadata": {"source": "loop"},
                },
                {
                    "threadId": "t 1",
                    "checkpointNs": "mid:leaf",
                    "checkpoint": {"id": "c/1", "state": {"step": 1}, "nextNodeIds": ["next"], "createdAt": "2026-12-15T10:00:01Z"},
                    "metadata": {},
                },
            ],
            "before": "c/1",
        }
        server = self.fixture(responder=lambda call: json_reply(page))
        threads = self.client(server).threads
        history = threads.get_history("t 1", checkpoint={"checkpoint_ns": "mid:leaf"})
        # Paging with the documented before=<last item>["checkpoint"] pattern with matching selector
        threads.get_history("t 1", checkpoint={"checkpoint_ns": "mid:leaf"}, before=history[-1]["checkpoint"])
        # Paging with before=<last item>["checkpoint"] alone carries its checkpoint_ns as checkpointNs
        threads.get_history("t 1", before=history[-1]["checkpoint"])
        # Paging with a LangGraph config carrying checkpoint_ns under configurable
        threads.get_history("t 1", before={"configurable": {"checkpoint_id": "c/1", "checkpoint_ns": "mid:leaf"}})
        # Paging with a before dict omitting checkpoint_ns keeps the selector namespace
        threads.get_history("t 1", checkpoint={"checkpoint_ns": "mid:leaf"}, before={"checkpoint_id": "c/1"})
        self.assertEqual([(m, p) for m, p, _ in self.calls(server)], [
            ("GET", THREAD + "/history?checkpointNs=mid%3Aleaf"),
            ("GET", THREAD + "/history?before=c%2F1&checkpointNs=mid%3Aleaf"),
            ("GET", THREAD + "/history?before=c%2F1&checkpointNs=mid%3Aleaf"),
            ("GET", THREAD + "/history?before=c%2F1&checkpointNs=mid%3Aleaf"),
            ("GET", THREAD + "/history?before=c%2F1&checkpointNs=mid%3Aleaf"),
        ])
        # Explicit namespace mismatches and invalid before checkpoint_ns values are refused before dispatch
        for bad_call in (
            lambda: threads.get_history("t 1", checkpoint={"checkpoint_ns": "mid:leaf"}, before={"checkpoint_id": "c/1", "checkpoint_ns": "other"}),
            lambda: threads.get_history("t 1", checkpoint={"checkpoint_ns": "mid:leaf"}, before={"checkpoint_id": "c/1", "checkpoint_ns": ""}),
            lambda: threads.get_history("t 1", before={"checkpoint_id": "c/1", "checkpoint_ns": "   "}),
            lambda: threads.get_history("t 1", before={"checkpoint_id": "c/1", "checkpoint_ns": 1}),
            lambda: threads.get_history("t 1", before={"checkpoint_id": "c/1", "checkpoint_ns": None}),
        ):
            with self.assertRaises(ValueError):
                bad_call()
        self.assertEqual(len(server.calls), 5)

    def test_async_facade_sends_the_namespace(self):
        aio = importlib.import_module("omega_client.aio")
        server = self.fixture(responder=lambda call: json_reply(STATE))
        threads = aio.AsyncClient(self.client(server)).threads
        asyncio.run(threads.get_state("t 1", checkpoint={"checkpoint_id": "c/1", "checkpoint_ns": "mid"}))
        self.assertEqual([(m, p) for m, p, _ in self.calls(server)], [("GET", THREAD + "/state?checkpointId=c%2F1&checkpointNs=mid")])


def new_suite():
    return unittest.TestSuite(SubgraphCheckpointContracts(name) for name in sorted(SubgraphCheckpointContracts.__dict__)
                              if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=_helpers.JsonResult).run(new_suite())
    if args.report is not None:
        report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
                  "tests_run": result.testsRun, "successful": result.wasSuccessful(),
                  "counts": {status: sum(case["status"] == status for case in result.cases)
                             for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
