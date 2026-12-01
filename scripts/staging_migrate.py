#!/usr/bin/env python3
"""Staging migrations only. No fixtures, ANN seed, model call or test-password reset.

psql gets connection fields via a minimal libpq environment, not argv. Raw SQL/
password/driver output is discarded; only fixed gate names are printed.
"""
import os
from pathlib import Path
import re
import subprocess
from urllib.parse import parse_qs, unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]


def connection(env, *, application=False):
    host = env.get("STAGING_NEON_HOST", "")
    if not re.fullmatch(r"ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech", host) or "-pooler." in host:
        raise ValueError("invalid target host")
    url = urlsplit(env.get("STAGING_DATABASE_OWNER_URL", ""))
    q = parse_qs(url.query)
    if (url.scheme not in ("postgres", "postgresql") or url.hostname != host
            or url.port not in (None, 5432) or not url.username or not url.password
            or unquote(url.username) == "app_user" or url.path in ("", "/") or url.fragment
            or unquote(url.path[1:]) != env.get("STAGING_NEON_DATABASE", "")
            or set(q) - {"sslmode", "channel_binding"}
            or q.get("sslmode") not in (["require"], ["verify-full"])
            or ("channel_binding" in q and q["channel_binding"] != ["require"])):
        raise ValueError("invalid owner connection")
    password = env.get("STAGING_APP_DB_PASSWORD", "")
    if (len(password) < 32 or password == unquote(url.password)
            or any(c in password for c in ("\x00", "\r", "\n"))
            or password == "change-me-in-ci-only"):
        raise ValueError("invalid app password")
    return {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "PGHOST": host,
            "PGPORT": "5432", "PGDATABASE": unquote(url.path[1:]),
            "PGUSER": "app_user" if application else unquote(url.username),
            "PGPASSWORD": password if application else unquote(url.password),
            "PGSSLMODE": q["sslmode"][0], "PGCHANNELBINDING": "require",
            "PGCONNECT_TIMEOUT": "20", "PGOPTIONS": "-c statement_timeout=60000 -c lock_timeout=15000",
            "STAGING_APP_DB_PASSWORD": password}


ROLE_CHECK = (ROOT / "db/tests/staging_app_role.sql").read_text()
PREPARE = ROLE_CHECK + """
DO $$ BEGIN
  IF current_user = 'app_user' THEN RAISE EXCEPTION 'owner_required'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    -- Pre-create without login/password so baseline never enables its CI password.
    CREATE ROLE app_user NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END $$;
"""
FINALIZE = ROLE_CHECK + """
\\getenv staging_password STAGING_APP_DB_PASSWORD
SELECT format('ALTER ROLE app_user LOGIN PASSWORD %L', :'staging_password') \\gexec
\\unset staging_password
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user' AND rolcanlogin AND NOT rolbypassrls AND NOT rolsuper)
  THEN RAISE EXCEPTION 'application_role_not_safe'; END IF;
END $$;
"""
APP_CHECK = """
DO $$ BEGIN
  IF current_user <> 'app_user' OR EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
  ) THEN RAISE EXCEPTION 'application_login_not_safe'; END IF;
  -- Without a tenant context, source and user rows must stay invisible.
  IF EXISTS (SELECT 1 FROM documents) OR EXISTS (SELECT 1 FROM users)
  THEN RAISE EXCEPTION 'tenant_isolation_failed'; END IF;
END $$;
"""


def run_gate(label, text, env):
    # No shell, no URL/password argv, no connection service/.psqlrc/logfile env.
    result = subprocess.run(["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1"],
                            input=text, text=True, env=env, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, timeout=600, check=False)
    if result.returncode:
        raise RuntimeError(label)
    print(f"PASS: {label}", flush=True)


def main():
    try:
        if os.environ.get("STAGING_MIGRATION_CONFIRM") != "MIGRATE_STAGING_ONLY":
            raise ValueError("confirmation required")
        owner = connection(os.environ)
        app = connection(os.environ, application=True)
        run_gate("Existing role safety and NOLOGIN creation", PREPARE, owner)
        for file in sorted((ROOT / "db/migrations").glob("*.sql")):
            run_gate(f"Migration {file.name}", file.read_text(), owner)
        run_gate("Schema contract", (ROOT / "db/tests/schema_contract.sql").read_text(), owner)
        run_gate("Role safety and application password installation", FINALIZE, owner)
        run_gate("app_user login, NOBYPASSRLS and tenant isolation", APP_CHECK, app)
    except Exception:
        raise SystemExit("FAIL: staging migration stopped; raw database diagnostics withheld. Check target, privileges and reviewed migrations. No fixtures were seeded.") from None
    print("Staging migration gates passed; schema only, no acceptance/deployment claim.")


if __name__ == "__main__":
    main()
