"""Offline tests: manual full CI recovery must not accept weaker evidence."""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import require_main_ci as gate  # noqa: E402

ENV = {"GITHUB_REF": "refs/heads/main", "GITHUB_SHA": "a" * 40,
       "GITHUB_REPOSITORY": "owner/repo", "GH_TOKEN": "private-token"}
RUN = {"head_sha": "a" * 40, "head_branch": "main", "event": "push",
       "head_repository": {"full_name": "owner/repo"},
       "status": "completed", "conclusion": "success"}


def response(runs):
    return subprocess.CompletedProcess([], 0, stdout=json.dumps({"workflow_runs": runs}))


class MainCiGate(unittest.TestCase):
    def test_accepts_push_and_manual_full_ci_only(self):
        for event in ("push", "workflow_dispatch"):
            with self.subTest(event=event), patch.object(gate.subprocess, "run", return_value=response([{**RUN, "event": event}])) as run:
                with contextlib.redirect_stdout(io.StringIO()):
                    gate.require(ENV)
                argv = run.call_args.args[0]
                self.assertIn("--paginate", argv)
                self.assertNotIn("--slurp", argv)
                self.assertIn("actions/workflows/ci.yml/runs", argv[-1])
                self.assertNotIn(ENV["GH_TOKEN"], str(argv))
                self.assertNotIn("shell", run.call_args.kwargs)

    def test_rejects_wrong_event_sha_branch_repo_or_outcome(self):
        cases = [{"event": "pull_request"}, {"event": "pull_request_target"},
                 {"head_sha": "b" * 40}, {"head_branch": "topic"},
                 {"head_repository": {"full_name": "fork/repo"}},
                 {"head_repository": {}}, {"status": "in_progress"},
                 {"conclusion": "failure"}, {"conclusion": "skipped"},
                 {"conclusion": "cancelled"}, {"conclusion": None}]
        for change in cases:
            with self.subTest(change=change), patch.object(gate.subprocess, "run", return_value=response([{**RUN, **change}])):
                with self.assertRaises(ValueError):
                    gate.require(ENV)

    def test_missing_run_fails_closed(self):
        with patch.object(gate.subprocess, "run", return_value=response([])):
            with self.assertRaises(ValueError):
                gate.require(ENV)

    def test_all_pages_examined(self):
        pages = [{"workflow_runs": []}, {"workflow_runs": [RUN]}]
        with patch.object(gate.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout="\n".join(json.dumps(page) for page in pages))):
            with contextlib.redirect_stdout(io.StringIO()):
                gate.require(ENV)

    def test_invalid_context_never_calls_github(self):
        for change in [{"GITHUB_REF": "refs/heads/topic"}, {"GITHUB_SHA": "bad"}, {"GITHUB_REPOSITORY": "bad?repo"}]:
            with patch.object(gate.subprocess, "run") as run:
                with self.assertRaises(ValueError):
                    gate.require({**ENV, **change})
                run.assert_not_called()

    def test_cli_failure_and_malformed_response_do_not_leak(self):
        for failure in [subprocess.CalledProcessError(1, ["private-token"], stderr="private-output"), ValueError("private-output")]:
            with patch.dict(os.environ, ENV, clear=True), patch.object(gate.subprocess, "run", side_effect=failure):
                with self.assertRaises(SystemExit) as error:
                    gate.main()
                self.assertNotIn("private-", str(error.exception))
                self.assertNotIn("no qualifying CI run", str(error.exception))
        with patch.dict(os.environ, ENV, clear=True), patch.object(gate.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout="private-invalid-json")):
            with self.assertRaises(SystemExit) as error:
                gate.main()
            self.assertNotIn("private-invalid-json", str(error.exception))

    def test_failure_categories_distinguish_missing_pending_failed_and_api(self):
        cases = [([], "missing"), ([{**RUN, "status": "queued", "conclusion": None}], "pending"),
                 ([{**RUN, "status": "in_progress", "conclusion": None}], "pending"),
                 ([{**RUN, "conclusion": "failure"}], "unsuccessful")]
        for runs, code in cases:
            with self.subTest(code=code), patch.object(gate.subprocess, "run", return_value=response(runs)):
                with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(gate.CiGateFailure) as error:
                    gate.require(ENV)
                self.assertEqual(error.exception.code, code)
        for exc, code in [(FileNotFoundError("private-path"), "client"),
                          (subprocess.CalledProcessError(1, [], stderr="private-error"), "client"),
                          (subprocess.TimeoutExpired([], 60, output="private-response"), "timeout")]:
            with self.subTest(code=code), patch.object(gate.subprocess, "run", side_effect=exc):
                with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(gate.CiGateFailure) as error:
                    gate.require(ENV)
                self.assertEqual(error.exception.code, code)

    def test_real_subprocess_cli_without_slurp_reads_paginated_objects(self):
        # Unlike a mocked subprocess, exercise argv, executable lookup, process
        # exit, JSON framing and main(). Fake gh models old CLI flag support.
        with tempfile.TemporaryDirectory() as temp:
            executable = Path(temp) / "gh"
            pages = "\n".join([json.dumps({"workflow_runs": []}), json.dumps({"workflow_runs": [RUN]})])
            executable.write_text(
                f"#!{sys.executable}\nimport sys\n"
                "if '--slurp' in sys.argv: sys.exit(42)\n"
                "if sys.argv[1:3] != ['api', '--paginate']: sys.exit(43)\n"
                f"sys.stdout.write({pages!r})\n"
            )
            executable.chmod(0o700)
            env = {**os.environ, **ENV, "PATH": temp + os.pathsep + os.environ["PATH"]}
            result = subprocess.run([sys.executable, str(ROOT / "scripts/require_main_ci.py")],
                                    env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("PASS: successful full ci.yml", result.stdout)
        self.assertNotIn(ENV["GH_TOKEN"], result.stdout + result.stderr)

    def test_invalid_json_pages_fail_closed_even_after_a_successful_page(self):
        success = json.dumps({"workflow_runs": [RUN]})
        for output in ["", "private-token", "[]", "{}", '{"workflow_runs":{}}',
                       '{"workflow_runs":[null]}', success + " private-token",
                       success + '\n{"workflow_runs": null}']:
            with self.subTest(output=output):
                with self.assertRaises(gate.CiGateFailure) as error:
                    gate.decode_runs(output)
                self.assertEqual(error.exception.code, "response")
                self.assertNotIn("private-token", str(error.exception))

    def test_null_source_and_unknown_status_never_qualify(self):
        for change in [{"head_repository": None}, {"status": "unknown"}]:
            with patch.object(gate.subprocess, "run", return_value=response([{**RUN, **change}])):
                with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(gate.CiGateFailure):
                    gate.require(ENV)

    def test_workflows_use_shared_gate_and_ci_manual_runs_same_jobs(self):
        for name in ("staging-deploy.yml", "staging-migrations.yml"):
            text = (ROOT / ".github/workflows" / name).read_text()
            self.assertIn("run: python3 scripts/require_main_ci.py", text)
            self.assertIn("actions: read", text)
            self.assertIn("github.ref == 'refs/heads/main'", text)
        ci = (ROOT / ".github/workflows/ci.yml").read_text()
        self.assertIn("  workflow_dispatch:", ci)
        self.assertNotIn("inputs.", ci)


if __name__ == "__main__":
    unittest.main()
