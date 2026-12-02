#!/usr/bin/env python3
"""Verify full CI on exact main SHA, with old/new gh CLI compatible pagination.

No dispatch, polling, deployment, secrets printing or acceptance of PR/older CI.
"""
import json
import os
import re
import subprocess


MESSAGES = {
    "context": "invalid context; gate requires main, a repository name and a full commit SHA",
    "client": "GitHub CLI could not query CI; check gh availability/version, actions:read permission and GitHub API access",
    "timeout": "GitHub API query timed out; CI status was not verified",
    "response": "GitHub CLI returned an invalid CI response; CI status was not verified",
    "missing": "no qualifying CI run for this SHA; Actions > ci > Run workflow on main, then wait for all jobs",
    "pending": "CI for this SHA is queued/running; wait for completion before a new staging run",
    "unsuccessful": "CI for this SHA has no successful completion; inspect failed/cancelled/skipped CI and fix it first",
    "unexpected": "unexpected CI gate error; status was not verified; inspect reviewed gate code",
}


class CiGateFailure(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(MESSAGES[code])


def decode_runs(output):
    # gh api --paginate emits successive JSON objects, not a JSON array.
    # Decode every complete object before considering success. --slurp is not
    # supported by older gh (e.g. 2.23.0), so do not depend on that flag.
    decoder = json.JSONDecoder()
    remaining = output.strip()
    runs = []
    if not remaining:
        raise CiGateFailure("response")
    try:
        while remaining:
            page, end = decoder.raw_decode(remaining)
            if not isinstance(page, dict) or not isinstance(page.get("workflow_runs"), list):
                raise ValueError("invalid page")
            if any(not isinstance(run, dict) for run in page["workflow_runs"]):
                raise ValueError("invalid run")
            runs.extend(page["workflow_runs"])
            remaining = remaining[end:].lstrip()
    except ValueError:
        raise CiGateFailure("response") from None
    return runs


def require(env):
    repo = env.get("GITHUB_REPOSITORY", "")
    sha = env.get("GITHUB_SHA", "")
    if (env.get("GITHUB_REF") != "refs/heads/main"
            or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo)
            or not re.fullmatch(r"[0-9a-f]{40}", sha)):
        raise CiGateFailure("context")
    print(f"CHECK: full ci.yml for main commit {sha}", flush=True)
    endpoint = (f"repos/{repo}/actions/workflows/ci.yml/runs"
                f"?head_sha={sha}&branch=main&per_page=100")
    try:
        result = subprocess.run(["gh", "api", "--paginate", endpoint],
                                capture_output=True, text=True, check=True, timeout=60)
    except subprocess.TimeoutExpired:
        raise CiGateFailure("timeout") from None
    except (OSError, subprocess.CalledProcessError):
        raise CiGateFailure("client") from None
    runs = decode_runs(result.stdout)
    # API endpoint restricts workflow, but still verify SHA/branch/event/source.
    matching = [run for run in runs
                if run.get("head_sha") == sha and run.get("head_branch") == "main"
                and run.get("event") in ("push", "workflow_dispatch")
                and isinstance(run.get("head_repository"), dict)
                and run["head_repository"].get("full_name") == repo]
    if any(run.get("status") == "completed" and run.get("conclusion") == "success"
           for run in matching):
        print("PASS: successful full ci.yml for exact main commit (push or manual CI)")
        return
    if not matching:
        raise CiGateFailure("missing")
    if any(run.get("status") in ("queued", "in_progress", "waiting", "pending", "requested")
           for run in matching):
        raise CiGateFailure("pending")
    raise CiGateFailure("unsuccessful")


def main():
    try:
        require(os.environ)
    except CiGateFailure as error:
        raise SystemExit("FAIL: " + MESSAGES[error.code]
                         + ". Exact-main CI requirement remains enforced. "
                         "No staging database/deployment commands were started by this gate.") from None
    except Exception:
        # Never echo raw CLI/parser exception data, API responses or tokens.
        raise SystemExit("FAIL: " + MESSAGES["unexpected"]
                         + ". No staging database/deployment commands were started by this gate.") from None


if __name__ == "__main__":
    main()
