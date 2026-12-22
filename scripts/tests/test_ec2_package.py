"""No credentials, Docker or AWS required for artifact safety tests."""
import hashlib
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ec2_package as package


class EC2ArtifactTests(unittest.TestCase):
    def test_allowlist_rejects_runtime_secrets_and_unrelated_source(self):
        for name in ["infra/ec2/.env", "/etc/passwd", "../secret.py", "graph/../secret.py",
                     "infra/ec2/private.key", "services/ingest-graph/src/.env.py",
                     "services/ingest-graph/src/__pycache__/foo.py", "db/dump.sql",
                     "apps/api/.dev.vars", "graph/credentials.json", "policies/.secrets.yaml"]:
            with self.subTest(name=name):
                self.assertFalse(package.allowed(name))
        for name in package.EXACT | {"graph/schema.cypher", "policies/plans.yaml",
                                     "services/ingest-graph/src/ingest_graph/config.py"}:
            self.assertTrue(package.allowed(name))

    def make_inputs(self, root):
        for name in package.EXACT:
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("synthetic source\n")

    def test_archive_checksums_allowlist_and_non_deployed_label(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.make_inputs(root)
            (root / "infra/ec2/.env").write_text("PRIVATE")
            output = root / "release.tgz"
            package.archive(root, [*package.EXACT, "infra/ec2/.env"], "synthetic", output)
            with tarfile.open(output) as tar:
                self.assertNotIn("infra/ec2/.env", tar.getnames())
                manifest = json.load(tar.extractfile("release-manifest.json"))
                self.assertEqual(manifest["kind"], "source-only-not-deployed")
                for name, digest in manifest["files"].items():
                    self.assertEqual(hashlib.sha256(tar.extractfile(name).read()).hexdigest(), digest)
                self.assertTrue(all(m.uid == 0 and m.mtime == 0 for m in tar.getmembers()))

    def test_missing_files_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError):
                package.archive(Path(directory), [], "synthetic", Path(directory) / "out.tgz")

    def test_symlink_cannot_smuggle_a_secret(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.make_inputs(root)
            target = root / "infra/ec2/compose.yml"
            target.unlink()
            target.symlink_to(root / "LICENSE")
            with self.assertRaises(ValueError):
                package.archive(root, list(package.EXACT), "synthetic", root / "out.tgz")


if __name__ == "__main__":
    unittest.main()
