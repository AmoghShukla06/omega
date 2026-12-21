from __future__ import annotations

import omega_client


def test_omega_client_defines_explicit_all_without_stdlib_leaks() -> None:
    assert hasattr(omega_client, "__all__")
    exported = omega_client.__all__
    assert isinstance(exported, list)
    assert len(exported) > 0
    assert len(exported) == len(set(exported)), "duplicate entries in __all__"

    for name in ("Client", "EventStream", "connect", "get_client", "get_sync_client", "__version__"):
        assert name in exported

    for leaked in ("os", "sys", "json", "re", "typing", "Any", "Optional", "Dict", "List", "annotations"):
        assert leaked not in exported

    for name in exported:
        assert hasattr(omega_client, name), f"{name!r} in __all__ is not defined on omega_client"

    ns: dict[str, object] = {}
    exec("from omega_client import *", {}, ns)
    assert set(ns.keys()) == set(exported)
