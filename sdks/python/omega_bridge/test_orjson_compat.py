"""Regression test for omega_bridge._orjson_compat."""
from __future__ import annotations

import datetime
import sys
import unittest
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))


class _BlockOrjson:
    def find_spec(self, fullname, path, target=None):
        if fullname == "orjson":
            raise ModuleNotFoundError("No module named 'orjson'", name="orjson")
        return None


class TestOrjsonCompat(unittest.TestCase):
    def test_fallback_provides_orjson_dumps_and_loads_when_missing(self):
        from omega_bridge._orjson_compat import ensure_orjson

        saved_mod = sys.modules.pop("orjson", None)
        blocker = _BlockOrjson()
        sys.meta_path.insert(0, blocker)
        try:
            had_real = ensure_orjson()
            self.assertFalse(had_real)
            import orjson

            sample_id = uuid.uuid4()
            payload = {
                "changeme": "output from call_model for: marker",
                "id": sample_id,
                "ts": datetime.datetime(2026, 12, 11, 12, 0, 0),
            }
            encoded = orjson.dumps(payload, option=orjson.OPT_SORT_KEYS)
            self.assertIsInstance(encoded, bytes)
            decoded = orjson.loads(encoded)
            self.assertEqual(decoded["changeme"], payload["changeme"])
            self.assertEqual(decoded["id"], str(sample_id))
            self.assertEqual(decoded["ts"], "2026-12-11T12:00:00")
        finally:
            sys.meta_path.remove(blocker)
            sys.modules.pop("orjson", None)
            if saved_mod is not None:
                sys.modules["orjson"] = saved_mod


if __name__ == "__main__":
    unittest.main()
