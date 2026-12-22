"""Verify omega-client PyPI metadata, classifiers, docs URLs, and README links."""
from __future__ import annotations

import re
import tomllib
import unittest
from pathlib import Path

PKG_ROOT = Path(__file__).resolve().parents[1]


class PyPiMetadataTests(unittest.TestCase):
    def test_pyproject_is_production_stable_and_points_to_omega_docs(self) -> None:
        meta = tomllib.loads((PKG_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        project = meta["project"]
        classifiers = project["classifiers"]
        self.assertIn("Development Status :: 5 - Production/Stable", classifiers)
        self.assertNotIn("Development Status :: 4 - Beta", classifiers)
        for py_ver in ("3.10", "3.11", "3.12", "3.13"):
            self.assertIn(f"Programming Language :: Python :: {py_ver}", classifiers)
        self.assertEqual(project["urls"]["Homepage"], "https://docs.futureagi.com/docs/omega/")
        self.assertEqual(project["urls"]["Documentation"], "https://docs.futureagi.com/docs/omega/")

    def test_readme_has_no_relative_links_and_documents_debian_ubuntu_venv(self) -> None:
        readme = (PKG_ROOT / "README.md").read_text(encoding="utf-8")
        # Every markdown link must be absolute (http/https/mailto) or an in-page anchor (#...).
        links = re.findall(r"\[[^\]]+\]\(([^)]+)\)", readme)
        self.assertGreater(len(links), 0, "expected links in README.md")
        bad = [
            href for href in links
            if not href.startswith(("https://", "http://", "#", "mailto:"))
        ]
        self.assertEqual(bad, [], f"Relative links break on PyPI: {bad}")
        self.assertIn("python3-venv", readme)


if __name__ == "__main__":
    unittest.main()
