#!/usr/bin/env python3
"""Read-only probe launcher: optional canonical URL stays in child env only."""
import os
from pathlib import Path
import subprocess
from staging_db_url import application_database_url, DatabaseUrlInputError

ROOT = Path(__file__).resolve().parents[1]


def run_probe(env):
    if (env.get("STAGING_DB_PROBE_CONFIRM") != "PROBE_STAGING_DATABASE_ONLY"
            or env.get("GITHUB_REF") != "refs/heads/main"):
        print("FAIL: probe requires main and PROBE_STAGING_DATABASE_ONLY; no database commands run")
        return 1
    try:
        url = application_database_url(env)
    except DatabaseUrlInputError as error:
        print("FAIL: " + str(error) + "; no database commands run. Raw values withheld.")
        return 1
    # No raw application password passed through to Node; no secret argv/files.
    child = {key: env[key] for key in ("PATH", "HOME", "TMPDIR", "PNPM_HOME", "GITHUB_REF",
                                      "STAGING_DB_PROBE_CONFIRM", "STAGING_NEON_HOST",
                                      "STAGING_NEON_DATABASE") if key in env}
    child["STAGING_DATABASE_URL"] = url
    print("START: read-only probe with selected database URL source", flush=True)
    try:
        result = subprocess.run(["pnpm", "--filter", "@platform/api", "exec", "tsx",
                                 "scripts/staging-db-probe.ts"], cwd=ROOT, env=child,
                                timeout=150, check=False)
    except (OSError, subprocess.TimeoutExpired):
        print("FAIL: probe launcher unavailable or timed out; raw diagnostics withheld")
        return 1
    return 0 if result.returncode == 0 else 1


if __name__ == "__main__":
    raise SystemExit(run_probe(os.environ))
