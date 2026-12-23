"""Stdlib bundle contracts against golden vectors from the built JavaScript client.

Run with python3 -I and --report in the assigned remote proof environment only.
Fixture construction follows the schema in bundle-vector-cases.json.
"""

import argparse
import base64
from dataclasses import FrozenInstanceError, fields, is_dataclass
import gzip
import hashlib
import importlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest


HERE = Path(__file__).resolve().parent
SRC = HERE.parent / "src"
sys.path.insert(0, str(SRC))
sys.dont_write_bytecode = True
ARCHIVE_PARITY = {"required": os.environ.get("OMEGA_BUNDLE_ARCHIVE_PARITY") == "require",
                  "matched": 0, "compared": 0, "cases": []}
VECTOR_SOURCE = None


def build_tree(root, case):
    """Directories, then files (explicit 0644/0755), then symlinks; create parents."""
    for relative in case.get("dirs", []):
        (root / relative).mkdir(parents=True, exist_ok=True)
    for item in case.get("files", []):
        target = root / item["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        # `parts` is the text in pieces, so that no made-up key stands in the cases as one word.
        data = (base64.b64decode(item["base64"]) if "base64" in item
                else "".join(item.get("parts") or [item["text"]]).encode(item.get("encoding", "utf-8")))
        target.write_bytes(data)
        target.chmod(0o755 if item.get("executable", False) else 0o644)
    for item in case.get("symlinks", []):
        target = root / item["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        target.symlink_to(item["target"])


class BundleTests(unittest.TestCase):
    def setUp(self):
        # A missing module is an assertion failure in every RED case, not a crash.
        package = importlib.util.find_spec("omega_client")
        self.assertIsNotNone(package, "omega_client must exist in the sibling src directory")
        locations = list(package.submodule_search_locations or [])
        self.assertIn((SRC / "omega_client").resolve(),
                      [Path(path).resolve() for path in locations])
        spec = importlib.util.find_spec("omega_client.bundle")
        self.assertIsNotNone(spec, "omega_client.bundle must be implemented")
        self.assertEqual(Path(spec.origin).resolve(), (SRC / "omega_client" / "bundle.py").resolve())
        try:
            self.module = importlib.import_module("omega_client.bundle")
        except ImportError as error:
            self.fail(f"omega_client.bundle must import: {error}")
        self.error_type = getattr(self.module, "BundleError", None)
        self.assertTrue(isinstance(self.error_type, type) and issubclass(self.error_type, Exception))
        for name in ("bundle_project", "file_exclusion", "directory_exclusion",
                     "is_excluded_from_bundle", "write_tar", "ProjectBundle"):
            self.assertTrue(callable(getattr(self.module, name, None)), f"{name} must be exported")

    def root(self):
        directory = tempfile.TemporaryDirectory(prefix="omega-python-bundle-")
        self.addCleanup(directory.cleanup)
        return Path(directory.name)

    def error(self, operation, message):
        with self.assertRaises(self.error_type) as caught:
            operation()
        self.assertEqual(str(caught.exception), message)

    def test_golden_vectors_cover_every_case(self):
        global VECTOR_SOURCE
        cases = json.loads((HERE / "bundle-vector-cases.json").read_text(encoding="utf-8"))["cases"]
        recorded = json.loads((HERE / "bundle-vectors.json").read_text(encoding="utf-8"))
        vectors = recorded["vectors"]
        # A rule added on one side only would pass every recorded case, so the tables themselves are compared.
        self.assertEqual(self.module._DIRECTORIES, recorded["rules"]["directories"])
        self.assertEqual([list(rule) for rule in self.module._CONTENT_RULES], recorded["rules"]["content"])
        self.assertTrue(cases, "Bundle cases must not be empty")
        self.assertTrue(vectors, "Placeholder vectors must be generated from the built JS client on the rig")
        self.assertEqual(len({case["id"] for case in cases}), len(cases), "Case ids must be unique")
        self.assertEqual([case["id"] for case in cases], [vector["id"] for vector in vectors])
        VECTOR_SOURCE = recorded.get("source")
        self.assertIsInstance(VECTOR_SOURCE, dict)
        self.assertEqual(VECTOR_SOURCE["dist"], "packages/agent-server/dist/deploy/bundle.js")
        self.assertIsInstance(VECTOR_SOURCE["commit"], str)
        for case, vector in zip(cases, vectors):
            with self.subTest(id=case["id"]), tempfile.TemporaryDirectory(prefix="omega-python-bundle-") as directory:
                root = Path(directory)
                build_tree(root, case)
                limits = {name: case[name] for name in ("max_bytes", "max_files", "allow_secret_files") if name in case}
                if "error" in vector:
                    with self.assertRaises(self.error_type) as caught:
                        self.module.bundle_project(root, **limits)
                    self.assertEqual(str(caught.exception).replace(str(root), "<root>"), vector["error"])
                    continue
                result = self.module.bundle_project(root, **limits)
                match = result.sha256 == vector["sha256"]
                ARCHIVE_PARITY["compared"] += 1
                ARCHIVE_PARITY["matched"] += int(match)
                ARCHIVE_PARITY["cases"].append({"id": case["id"], "match": match})
                self.assertEqual(result.root, os.path.abspath(root))
                self.assertIsInstance(result.files, tuple)
                self.assertTrue(all(isinstance(row, tuple) for row in result.files))
                self.assertIsInstance(result.excluded, tuple)
                self.assertTrue(all(isinstance(row, tuple) for row in result.excluded))
                self.assertEqual(result.files, tuple((row["path"], row["size"], row["executable"])
                                                    for row in vector["files"]))
                self.assertEqual(result.excluded, tuple((row["path"], row["reason"]) for row in vector["excluded"]))
                self.assertEqual(result.content_sha256, vector["contentSha256"])
                self.assertIsInstance(result.archive, bytes)
                self.assertEqual(result.archive[:10], bytes.fromhex("1f8b08000000000002ff"))
                tar = gzip.decompress(result.archive)
                self.assertEqual(hashlib.sha256(tar).hexdigest(), result.content_sha256)
                self.assertEqual(hashlib.sha256(result.archive).hexdigest(), result.sha256)
                self.assertEqual(tar, base64.b64decode(vector["tarBase64"]))
                if ARCHIVE_PARITY["required"]:
                    self.assertTrue(match, "Archive SHA differs from the built JS client")

    def test_allow_secret_files_takes_a_list(self):
        root = self.root()
        (root / "agent.py").write_text("1\n")
        self.error(lambda: self.module.bundle_project(root, allow_secret_files="agent.py"),
                   "allow_secret_files is a list of project-relative paths, not one string.")

    def test_exclusion_helpers_match_exact_names_and_path_parts(self):
        secret = (".env", ".ENV", ".env.", ".env.local", ".Env.Local", ".env.example.backup", ".envrc", ".dev.vars",
                  ".npmrc", ".NPMRC", ".netrc", ".pypirc", ".htpasswd", "id_rsa", "ID_RSA", "id_dsa", "id_ecdsa",
                  "id_ed25519", "credentials-prod.json", "token.json", "secrets.yaml", "kubeconfig",
                  "my-service-account.json", "a.tfstate", "a.tfvars.json",
                  "a.pem", "a.PEM", "a.key", "a.p12", "a.pfx", "a.jks", "a.keystore")
        for name in secret:
            with self.subTest(secret=name):
                self.assertEqual(self.module.file_exclusion(name), "secret")
        for name in (".DS_Store", "Thumbs.db"):
            self.assertEqual(self.module.file_exclusion(name), "os")
        for name in (".env.example", ".ENV.EXAMPLE", "credentials.yaml", "id_rsa.pub", "a.pem.txt", "monkey", "a.keyx", "env", ".omega", "node_modules",
                     "a.pem\n", "a.Key", "a.keyſtore"):
            self.assertIsNone(self.module.file_exclusion(name), name)
        directories = {".omega": "local-state", "node_modules": "dependencies", ".git": "version-control",
                       ".hg": "version-control", ".svn": "version-control", ".venv": "dependencies",
                       "dist": "local-state", "secrets": "secret", ".ssh": "secret"}
        for name, reason in directories.items():
            self.assertEqual(self.module.directory_exclusion(name), reason)
        for name in ("src", ".env", "Node_modules", "foo.git", ".GIT"):
            self.assertIsNone(self.module.directory_exclusion(name), name)
        for relative in (".omega", "src/node_modules/a", "./src//.git/", "x/.env.local", "x/a.PEM", ".hg/a", ".svn/a"):
            self.assertTrue(self.module.is_excluded_from_bundle(relative), relative)
        for relative in ("", ".", "///./", "src/main.py", "./.env.example", ".env/main.py", "x/.npmrc/child", "a/.gitignore"):
            self.assertFalse(self.module.is_excluded_from_bundle(relative), relative)

    def test_project_bundle_is_frozen_and_deterministic(self):
        root = self.root()
        build_tree(root, {"files": [{"path": "main.py", "text": "print('fixture')\n", "executable": True}]})
        result = self.module.bundle_project(str(root / "."))
        self.assertIsInstance(result, self.module.ProjectBundle)
        self.assertTrue(is_dataclass(result))
        self.assertEqual([field.name for field in fields(result)],
                         ["root", "files", "excluded", "archive", "sha256", "content_sha256"])
        with self.assertRaises(FrozenInstanceError):
            result.root = "changed"
        os.utime(root / "main.py", (123456789, 123456789))
        (root / "main.py").chmod(0o711)
        self.assertEqual(self.module.bundle_project(root), result)
        (root / "main.py").chmod(0o640)
        self.assertNotEqual(self.module.bundle_project(root).content_sha256, result.content_sha256)

    def test_root_alias_is_not_followed_as_an_entry(self):
        parent = self.root()
        root = parent / "project"
        root.mkdir()
        build_tree(root, {"files": [{"path": "main.py", "text": "fixture"}]})
        alias = parent / "alias"
        alias.symlink_to(root, target_is_directory=True)
        result = self.module.bundle_project(alias)
        self.assertEqual(result.root, os.path.abspath(alias))
        self.assertEqual(result.archive, self.module.bundle_project(root).archive)

    def test_non_regular_entry_is_refused_before_file_exclusion(self):
        root = self.root()
        os.mkfifo(root / ".env")
        self.error(lambda: self.module.bundle_project(root),
                   "The project has .env, which is neither a file nor a directory.")

    def test_size_limit_uses_js_half_up_rounding(self):
        root = self.root()
        (root / "data.bin").write_bytes(b"x" * (512 * 1024 + 1))
        self.error(lambda: self.module.bundle_project(root, max_bytes=512 * 1024),
                   "The project is larger than 1 MB without its excluded files; a bundle holds source, not data.")

    def test_tar_headers_padding_and_given_entry_order(self):
        entries = [{"path": f"{6 - index}.bin", "data": bytes([index]) * size, "executable": index % 2 == 1}
                   for index, size in enumerate((0, 1, 511, 512, 513, 1024))]
        tar = self.module.write_tar(entries)
        self.assertIsInstance(tar, bytes)
        offset = 0
        for entry in entries:
            block = tar[offset:offset + 512]
            size = len(entry["data"])
            self.assertEqual(block[:100], entry["path"].encode().ljust(100, b"\0"))
            self.assertEqual(block[100:108], b"0000755\0" if entry["executable"] else b"0000644\0")
            self.assertEqual(block[108:124], b"0000000\0" * 2)
            self.assertEqual(block[124:136], f"{size:011o}\0".encode())
            self.assertEqual(block[136:148], b"00000000000\0")
            checksum = sum(block[:148] + b" " * 8 + block[156:])
            self.assertEqual(block[148:156], f"{checksum:06o}\0 ".encode())
            self.assertEqual(block[156:157], b"0")
            self.assertEqual(block[157:257], b"\0" * 100)
            self.assertEqual(block[257:265], b"ustar\x0000")
            self.assertEqual(block[265:], b"\0" * (512 - 265))
            self.assertEqual(tar[offset + 512:offset + 512 + size], entry["data"])
            pad = (-size) % 512
            self.assertEqual(tar[offset + 512 + size:offset + 512 + size + pad], b"\0" * pad)
            offset += 512 + size + pad
        self.assertEqual(tar[offset:], b"\0" * 1024)
        self.assertEqual(self.module.write_tar([]), b"\0" * 1024)
        with tarfile.open(fileobj=io.BytesIO(tar), mode="r:") as archive:
            self.assertEqual(archive.getnames(), [entry["path"] for entry in entries])
            for member, entry in zip(archive.getmembers(), entries):
                self.assertEqual((member.uid, member.gid, member.mtime), (0, 0, 0))
                self.assertEqual((member.uname, member.gname), ("", ""))
                self.assertEqual(archive.extractfile(member).read(), entry["data"])

    def test_tar_uses_first_fitting_slash_and_utf8_byte_limits(self):
        splits = [("é" * 50, "", "é" * 50),
                  ("a" * 30 + "/" + "b" * 30 + "/" + "c" * 60, "a" * 30, "b" * 30 + "/" + "c" * 60),
                  ("a" * 50 + "/" + "b" * 50 + "/" + "c" * 60, "a" * 50 + "/" + "b" * 50, "c" * 60),
                  ("é" * 77 + "a/" + "b" * 100, "é" * 77 + "a", "b" * 100)]
        for path, prefix, name in splits:
            with self.subTest(path=path):
                tar = self.module.write_tar([{"path": path, "data": b"", "executable": False}])
                self.assertEqual(tar[:100], name.encode("utf-8").ljust(100, b"\0"))
                self.assertEqual(tar[345:500], prefix.encode("utf-8").ljust(155, b"\0"))

    def test_tar_refuses_non_plain_and_unsplittable_paths(self):
        for path in ("", "/main.py", ".", "..", "a//b", "a/./b", "a/../b", "a/", '/"é\n😀'):
            with self.subTest(path=path):
                self.error(lambda: self.module.write_tar([{"path": path, "data": b"", "executable": False}]),
                           "A bundle path must be relative and plain: " + json.dumps(path, ensure_ascii=False))
        for path in ("a" * 101, "é" * 51, "a" * 156 + "/b", "a/" + "b" * 101):
            with self.subTest(path=path):
                self.error(lambda: self.module.write_tar([{"path": path, "data": b"", "executable": False}]),
                           "A bundle path is too long for a tar header (255 bytes, a file name 100): " + path)

    def test_tar_rejects_octal_overflow_before_allocating_data(self):
        class Oversized:
            def __len__(self):
                return 8 ** 11
        self.error(lambda: self.module.write_tar([{"path": "huge", "data": Oversized(), "executable": False}]),
                   f"A tar field cannot hold {8 ** 11}")


class JsonResult(unittest.TextTestResult):
    """One row per test, retaining subtest failures in the final report."""
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.cases, self.rows = [], {}

    def startTest(self, test):
        super().startTest(test)
        row = {"id": test.id(), "status": "RUNNING", "failuretype": None}
        self.cases.append(row)
        self.rows[test.id()] = row

    def record(self, test, status, error=None):
        self.rows[test.id()]["status"] = status
        if error is not None:
            self.rows[test.id()]["failuretype"] = error[0].__name__

    def addSuccess(self, test):
        super().addSuccess(test)
        self.record(test, "PASS")

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.record(test, "FAIL", err)

    def addError(self, test, err):
        super().addError(test, err)
        self.record(test, "ERROR", err)

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        self.record(test, "SKIP")
        self.rows[test.id()]["reason"] = reason

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is not None:
            self.record(test, "FAIL" if issubclass(err[0], test.failureException) else "ERROR", err)
            self.rows[test.id()].setdefault("subtests", []).append(
                {"id": subtest.id(), "failuretype": err[0].__name__})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", required=True, type=Path, help="Absolute JSON output path")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(BundleTests)
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(suite)
    report = {"evidence": "built-js-bundle-golden-vectors", "source": VECTOR_SOURCE,
              "tests_run": result.testsRun, "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases)
                         for status in ("PASS", "FAIL", "ERROR", "SKIP")},
              "cases": result.cases, "archive_sha256_parity": ARCHIVE_PARITY}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"bundle archive SHA parity: {ARCHIVE_PARITY['matched']}/{ARCHIVE_PARITY['compared']}", file=sys.stderr)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
