#!/usr/bin/env python3
"""Require successful full ci.yml at this exact main SHA, never PR/other SHA CI.

Manual CI is a recovery path when push CI did not start. It runs the same jobs;
no workflow dispatch, mutation, waiting loop or gate bypass happens here.
"""
import json
import os
import re
import subprocess


def require(env):
    repo = env.get("GITHUB_REPOSITORY", "")
    sha = env.get("GITHUB_SHA", "")
    if (env.get("GITHUB_REF") != "refs/heads/main"
            or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo)
            or not re.fullmatch(r"[0-9a-f]{40}", sha)):
        raise ValueError("invalid main CI gate context")
    # Restrict the workflow by API endpoint, then independently verify each run.
    # Paginate so unrelated attempts cannot hide a successful matching run.
    endpoint = (f"repos/{repo}/actions/workflows/ci.yml/runs"
                f"?head_sha={sha}&branch=main&per_page=100")
    result = subprocess.run(["gh", "api", "--paginate", "--slurp", endpoint],
                            capture_output=True, text=True, check=True, timeout=60)
    pages = json.loads(result.stdout)
    runs = [run for page in pages for run in page["workflow_runs"]]
    if any(run.get("head_sha") == sha and run.get("head_branch") == "main"
           and run.get("event") in ("push", "workflow_dispatch")
           and run.get("head_repository", {}).get("full_name") == repo
           and run.get("status") == "completed" and run.get("conclusion") == "success"
           for run in runs):
        print("PASS: successful full ci.yml for exact main commit (push or manual CI)")
        return
    raise ValueError("no successful matching CI")


def main():
    try:
        require(os.environ)
    except Exception:
        # No CLI output, API response or token is echoed on failure.
        raise SystemExit(
            "FAIL: cannot verify successful ci.yml for this exact main commit. "
            "Check Actions > ci: if missing, use Run workflow on main; if running, wait; "
            "if failed, fix CI first. Then start a NEW staging run on the validated main "
            "commit. PR/older-commit CI does not qualify. If CI is green but this gate "
            "still fails, check GitHub API availability and actions:read permission. "
            "No staging database/deployment commands were started by this gate."
        ) from None


if __name__ == "__main__":
    main()
