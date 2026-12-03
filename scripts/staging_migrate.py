#!/usr/bin/env python3
"""Staging migrations only. No fixtures, ANN seed, model call or test-password reset.

psql gets connection fields via a minimal libpq environment, not argv. Raw SQL/
password/driver output is discarded; only reviewed validation and gate messages are printed.
"""
import os
from pathlib import Path
import re
import subprocess
from urllib.parse import parse_qs, unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]


# Only these reviewed messages may be printed; never stringify parser/driver errors.
VALIDATION_ERRORS = {
    "confirmation": "confirmation must be MIGRATE_STAGING_ONLY",
    "host": "STAGING_NEON_HOST must be a direct Neon hostname, not a URL or pooler",
    "database": "STAGING_NEON_DATABASE must be set without surrounding whitespace",
    "owner_missing": "STAGING_DATABASE_OWNER_URL is missing or empty",
    "owner_format": "STAGING_DATABASE_OWNER_URL must be a PostgreSQL URI only; no psql wrapper, quotes or whitespace",
    "owner_credentials": "owner URI must contain an owner username and password; app_user is not allowed",
    "owner_host": "owner URI hostname must match STAGING_NEON_HOST; verify the staging branch",
    "owner_database": "owner URI database must match STAGING_NEON_DATABASE",
    "owner_port": "owner URI port must be 5432 or omitted",
    "owner_options": "owner URI query allows only sslmode and channel_binding, without empty values",
    "owner_tls": "owner URI requires sslmode=require or verify-full, and channel_binding=require if supplied",
    "app_password_missing": "STAGING_APP_DB_PASSWORD is missing or empty; set it in staging-evals Environment secrets",
    "app_password_control": "STAGING_APP_DB_PASSWORD contains NUL, CR or LF; remove copied line breaks and save the original raw password",
    "app_password_placeholder": "STAGING_APP_DB_PASSWORD is the forbidden CI placeholder; use a password-manager generated application password",
    "app_password_short": "STAGING_APP_DB_PASSWORD has fewer than 32 characters; use an application password of at least 32 characters",
    "app_password_owner": "STAGING_APP_DB_PASSWORD matches the decoded owner password; application and owner passwords must be different",
}


class ValidationFailure(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(VALIDATION_ERRORS[code])


class GateFailure(RuntimeError):
    """Contains only an allowlisted category, never subprocess diagnostics."""


def connection(env, *, application=False):
    host = env.get("STAGING_NEON_HOST", "")
    if not re.fullmatch(r"ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech", host) or "-pooler." in host:
        raise ValidationFailure("host")
    database = env.get("STAGING_NEON_DATABASE", "")
    if not database or database != database.strip():
        raise ValidationFailure("database")
    raw = env.get("STAGING_DATABASE_OWNER_URL", "")
    if not raw:
        raise ValidationFailure("owner_missing")
    if any(c.isspace() for c in raw) or any(c in raw for c in ("'", '"', "\x00")):
        raise ValidationFailure("owner_format")
    try:
        url = urlsplit(raw)
        host_in_url = url.hostname
        port = url.port
    except ValueError:
        raise ValidationFailure("owner_format") from None
    if url.scheme not in ("postgres", "postgresql") or url.fragment:
        raise ValidationFailure("owner_format")
    if not url.username or not url.password or unquote(url.username) == "app_user":
        raise ValidationFailure("owner_credentials")
    if host_in_url != host:
        raise ValidationFailure("owner_host")
    if port not in (None, 5432):
        raise ValidationFailure("owner_port")
    if url.path in ("", "/") or unquote(url.path[1:]) != database:
        raise ValidationFailure("owner_database")
    try:
        q = parse_qs(url.query, keep_blank_values=True, strict_parsing=True)
    except ValueError:
        raise ValidationFailure("owner_options") from None
    if set(q) - {"sslmode", "channel_binding"} or any("" in values for values in q.values()):
        raise ValidationFailure("owner_options")
    if (q.get("sslmode") not in (["require"], ["verify-full"])
            or ("channel_binding" in q and q["channel_binding"] != ["require"])):
        raise ValidationFailure("owner_tls")
    password = env.get("STAGING_APP_DB_PASSWORD", "")
    if not password:
        raise ValidationFailure("app_password_missing")
    if any(c in password for c in ("\x00", "\r", "\n")):
        raise ValidationFailure("app_password_control")
    if password == "change-me-in-ci-only":
        raise ValidationFailure("app_password_placeholder")
    if len(password) < 32:
        raise ValidationFailure("app_password_short")
    if password == unquote(url.password):
        raise ValidationFailure("app_password_owner")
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
# The contract requires rolcanlogin=true. Install password/login and validate
# the complete contract in ONE owner transaction. NOLOGIN remains externally
# visible until COMMIT; an ON_ERROR_STOP failure closes psql and rolls back both.
# Migrations above are separate committed gates and are not rolled back here.
SCHEMA_CONTRACT = (ROOT / "db/tests/schema_contract.sql").read_text()
FINALIZE_TRANSACTION = "BEGIN;\n" + FINALIZE + SCHEMA_CONTRACT + "\nCOMMIT;\n"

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
    print(f"START: {label}", flush=True)
    try:
        result = subprocess.run(["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1"],
                                input=text, text=True, env=env, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=600, check=False)
    except FileNotFoundError:
        raise GateFailure("psql client is not installed") from None
    except subprocess.TimeoutExpired:
        raise GateFailure("database gate timed out; inspect the last START line") from None
    if result.returncode:
        # psql: 2 = connection failure; 3 = SQL/script failure with ON_ERROR_STOP.
        reason = {
            2: "database connection failed; check credentials, endpoint, TLS/channel binding and network access",
            3: "database SQL gate failed; check the last START line, role privileges and reviewed SQL",
        }.get(result.returncode, "psql execution failed; inspect the last START line")
        raise GateFailure(reason)
    print(f"PASS: {label}", flush=True)


def main():
    try:
        if os.environ.get("STAGING_MIGRATION_CONFIRM") != "MIGRATE_STAGING_ONLY":
            raise ValidationFailure("confirmation")
        owner = connection(os.environ)
        app = connection(os.environ, application=True)
        print("PASS: staging input validation (no database changes yet)", flush=True)
        run_gate("Owner connection (read-only SELECT 1)", "SELECT 1;", owner)
        run_gate("Existing role safety and NOLOGIN creation", PREPARE, owner)
        for file in sorted((ROOT / "db/migrations").glob("*.sql")):
            run_gate(f"Migration {file.name}", file.read_text(), owner)
        run_gate("Role safety, application password and schema contract (atomic transaction)",
                 FINALIZE_TRANSACTION, owner)
        run_gate("app_user login, NOBYPASSRLS and tenant isolation", APP_CHECK, app)
    except ValidationFailure as error:
        raise SystemExit("FAIL: input validation: " + VALIDATION_ERRORS[error.code]
                         + ". No database commands were run.") from None
    except GateFailure as error:
        raise SystemExit("FAIL: " + str(error)
                         + ". Raw diagnostics withheld. No fixtures seeded; earlier gates may have committed changes.") from None
    except Exception:
        raise SystemExit("FAIL: staging migration stopped; raw database diagnostics withheld. Check target, privileges and reviewed migrations. No fixtures were seeded.") from None
    print("Staging migration gates passed; schema only, no acceptance/deployment claim.")


if __name__ == "__main__":
    main()
