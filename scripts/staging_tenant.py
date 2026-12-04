#!/usr/bin/env python3
"""One explicitly approved synthetic tenant; no users, secrets or role changes."""
import os
from staging_migrate import connection, run_gate, ValidationFailure, VALIDATION_ERRORS, GateFailure

TENANT_ID = "a82fba58-9037-4ec8-93ea-05618c5f530d"
CONFIRMATION = "CREATE_SYNTHETIC_STAGING_TENANT"
# Fixed constants only: no workflow SQL/UUID/name interpolation from user input.
SQL = """
BEGIN;
SET LOCAL search_path = public, pg_catalog;
SET LOCAL app.tenant_id = 'a82fba58-9037-4ec8-93ea-05618c5f530d';
SELECT pg_advisory_xact_lock(472903115);
DO $$ BEGIN
  IF current_user = 'app_user' THEN RAISE EXCEPTION 'owner_required'; END IF;
END $$;
INSERT INTO public.tenants (id, name, plan, status)
VALUES ('a82fba58-9037-4ec8-93ea-05618c5f530d', 'Synthetic staging smoke tenant', 'free', 'active')
ON CONFLICT (id) DO NOTHING;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.tenants
    WHERE id = 'a82fba58-9037-4ec8-93ea-05618c5f530d'
      AND name = 'Synthetic staging smoke tenant' AND plan = 'free'
      AND status = 'active' AND external_org_id IS NULL
  ) THEN RAISE EXCEPTION 'existing_tenant_mismatch'; END IF;
END $$;
COMMIT;
"""


def main():
    # Reject before parsing credentials or executing any SQL.
    if os.environ.get("STAGING_TENANT_CONFIRM") != CONFIRMATION:
        raise SystemExit("FAIL: confirmation must be CREATE_SYNTHETIC_STAGING_TENANT; no database commands run")
    try:
        owner = connection(os.environ)
        # Shared validation requires the existing application password too, but
        # this workflow never uses it in SQL, changes it, or passes it to psql.
        owner.pop("STAGING_APP_DB_PASSWORD", None)
        run_gate("Synthetic tenant create-or-verify (atomic)", SQL, owner)
    except ValidationFailure as error:
        raise SystemExit("FAIL: " + VALIDATION_ERRORS[error.code] + "; no database commands run") from None
    except GateFailure as error:
        raise SystemExit("FAIL: " + str(error) + "; raw diagnostics withheld. If commit outcome is uncertain, safely rerun this workflow.") from None
    except Exception:
        raise SystemExit("FAIL: tenant workflow stopped; raw diagnostics withheld. Verify target and reviewed schema; safely rerun if outcome uncertain.") from None
    print("PASS: synthetic tenant exists with expected identity, free plan and active status")
    print("Clerk Public metadata tenant_id: " + TENANT_ID)
    print("No Clerk claims/users provisioned; no RLS, passwords or existing tenant fields changed. Not an auth/DB acceptance result.")


if __name__ == "__main__":
    main()
