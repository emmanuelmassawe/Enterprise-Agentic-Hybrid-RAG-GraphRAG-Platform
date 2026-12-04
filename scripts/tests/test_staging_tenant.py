"""Offline synthetic tenant workflow contract; no network/database access."""
import contextlib
import io
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
import staging_tenant as tenant
from staging_migrate import GateFailure, ValidationFailure


class TenantTests(unittest.TestCase):
    def test_confirmation_fail_closed(self):
        for value in ('', 'CREATE', tenant.CONFIRMATION + ' '):
            with patch.dict(os.environ, {'STAGING_TENANT_CONFIRM': value}, clear=True), patch.object(tenant, 'connection') as conn, patch.object(tenant, 'run_gate') as run:
                with self.assertRaises(SystemExit):
                    tenant.main()
                conn.assert_not_called()
                run.assert_not_called()

    def test_output_and_single_transaction_gate(self):
        owner = {'PGPASSWORD': 'private-owner-password', 'STAGING_APP_DB_PASSWORD': 'private-app-password'}
        output = io.StringIO()
        with patch.dict(os.environ, {'STAGING_TENANT_CONFIRM': tenant.CONFIRMATION}, clear=True), patch.object(tenant, 'connection', return_value=owner), patch.object(tenant, 'run_gate') as run, contextlib.redirect_stdout(output):
            tenant.main()
        run.assert_called_once_with('Synthetic tenant create-or-verify (atomic)', tenant.SQL, {'PGPASSWORD': 'private-owner-password'})
        self.assertIn(str(uuid.UUID(tenant.TENANT_ID)), output.getvalue())
        self.assertNotIn('private-', output.getvalue())

    def test_failures_never_emit_success_id_or_raw_exception(self):
        for error in (GateFailure('database SQL gate failed'), RuntimeError('private-connection-url'), ValidationFailure('owner_host')):
            with patch.dict(os.environ, {'STAGING_TENANT_CONFIRM': tenant.CONFIRMATION}, clear=True), patch.object(tenant, 'connection', return_value={}), patch.object(tenant, 'run_gate', side_effect=error), contextlib.redirect_stdout(io.StringIO()) as output:
                with self.assertRaises(SystemExit) as caught:
                    tenant.main()
                self.assertNotIn('private-connection-url', str(caught.exception))
                self.assertNotIn(tenant.TENANT_ID, output.getvalue())

    def test_sql_contract(self):
        sql = tenant.SQL.upper()
        self.assertTrue(sql.strip().startswith('BEGIN;'))
        self.assertTrue(sql.strip().endswith('COMMIT;'))
        self.assertIn('PG_ADVISORY_XACT_LOCK', sql)
        self.assertIn('SET LOCAL APP.TENANT_ID', sql)
        self.assertIn('ON CONFLICT (ID) DO NOTHING', sql)
        self.assertIn("RAISE EXCEPTION 'EXISTING_TENANT_MISMATCH'", sql)
        self.assertIn('EXTERNAL_ORG_ID IS NULL', sql)
        for forbidden in ('UPDATE ', 'DELETE ', 'ALTER ', 'CREATE ROLE', 'INSERT INTO PUBLIC.USERS', 'DISABLE ROW LEVEL', 'BYPASSRLS'):
            self.assertNotIn(forbidden, sql)

    def test_workflow_safety_contract(self):
        text = (ROOT / '.github/workflows/staging-tenant.yml').read_text()
        for required in ('workflow_dispatch:', "github.ref == 'refs/heads/main'", "inputs.confirmation == 'CREATE_SYNTHETIC_STAGING_TENANT'", 'environment: staging-evals', 'group: staging-control-plane', 'cancel-in-progress: false', 'python3 scripts/require_main_ci.py', 'persist-credentials: false', 'python3 -m unittest discover', 'python3 scripts/staging_tenant.py'):
            self.assertIn(required, text)
        self.assertNotIn('scripts/staging_migrate.py', text)
        self.assertNotIn('upload-artifact', text)
