"""Offline safety tests: mock psql/pnpm; never contact a database.

Run from the repo root: python3 -m unittest discover -s scripts/tests -v
"""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
# Deliberately synthetic credentials; never copy a real secret into test code.
TEST_URL = "postgresql://test:synthetic-secret@ep-offline.us-east-2.aws.neon.tech/testing?sslmode=require"


class NeonRunnerSafety(unittest.TestCase):
    def run_runner(self, *, url=TEST_URL, confirmation="TESTING_ONLY", fail=False):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            marker = work / "invocations"
            for command in ("psql", "pnpm"):
                executable = work / command
                executable.write_text(
                    '#!/bin/sh\nprintf "called\\n" >> "$MOCK_MARKER"\n'
                    'echo "private-database-diagnostics $DATABASE_URL" >&2\n'
                    'test "$MOCK_FAIL" != "1"\n'
                )
                executable.chmod(0o700)
            env = {**os.environ, "PATH": f"{directory}:{os.environ['PATH']}",
                   "DATABASE_URL": url, "NEON_TEST_CONFIRM": confirmation,
                   "MOCK_MARKER": str(marker), "MOCK_FAIL": "1" if fail else "0",
                   "GITHUB_ACTIONS": "false"}
            result = subprocess.run(["bash", "scripts/neon-test.sh"], cwd=ROOT,
                                    env=env, text=True, capture_output=True, timeout=20)
            output = result.stdout + result.stderr
            self.assertNotIn("synthetic-secret", output)
            self.assertNotIn("private-database-diagnostics", output)
            return result, marker.exists()

    def test_requires_confirmation_before_any_database_command(self):
        result, invoked = self.run_runner(confirmation="")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(invoked)

    def test_requires_secret(self):
        result, invoked = self.run_runner(url="")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(invoked)

    def test_rejects_pooler_insecure_malformed_and_non_neon_urls(self):
        for url in (TEST_URL.replace("ep-offline.", "ep-offline-pooler."),
                    TEST_URL.replace("sslmode=require", "sslmode=disable"),
                    TEST_URL.replace(".neon.tech", ".example.com"),
                    TEST_URL.replace(".neon.tech", ".neon.tech.evil.invalid"),
                    "not-a-url"):
            with self.subTest(url=url):
                result, invoked = self.run_runner(url=url)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(invoked)

    def test_runs_all_three_gates_without_printing_raw_diagnostics(self):
        result, invoked = self.run_runner()
        self.assertEqual(result.returncode, 0)
        self.assertTrue(invoked)
        self.assertEqual(result.stdout.count("PASS:"), 3)

    def test_failure_stops_later_gates_and_hides_diagnostics(self):
        result, invoked = self.run_runner(fail=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(invoked)
        self.assertIn("FAIL: Migrations", result.stderr)
        self.assertNotIn("PASS:", result.stdout)


if __name__ == "__main__":
    unittest.main()
