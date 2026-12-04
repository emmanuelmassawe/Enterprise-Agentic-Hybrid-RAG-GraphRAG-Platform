"""Offline workflow guard checks; never execute a network probe."""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]


class RuntimeProbeWorkflowTests(unittest.TestCase):
    def test_probe_workflow_is_explicit_main_only_and_read_only(self):
        text = (ROOT / '.github/workflows/staging-db-probe.yml').read_text()
        for required in ('workflow_dispatch:', "github.ref == 'refs/heads/main'", "inputs.confirmation == 'PROBE_STAGING_DATABASE_ONLY'", 'environment: staging-evals', 'group: staging-control-plane', 'cancel-in-progress: false', 'python3 scripts/require_main_ci.py', 'persist-credentials: false', 'node-version: 22', 'vitest run scripts/staging-db-probe.test.ts', 'python3 scripts/staging_db_probe.py', 'secrets.STAGING_DATABASE_URL'):
            self.assertIn(required, text)
        for forbidden in ('wrangler deploy', 'staging_migrate.py', 'CLOUDFLARE_API_TOKEN', 'DATABASE_OWNER_URL', 'upload-artifact', 'schedule:'):
            self.assertNotIn(forbidden, text)

    def test_probe_uses_actual_dialect_and_health_without_persistent_writes(self):
        text = (ROOT / 'apps/api/scripts/staging-db-probe.ts').read_text()
        for required in ('new NeonPoolDialect', 'withTenantReadOnly', 'new NeonHealthStore(db).warm', 'warmupFailureCategory', 'await db.destroy()', 'connectionTimeoutMillis: 20000', 'query_timeout: 20000'):
            self.assertIn(required, text)
        for forbidden in ('INSERT INTO', 'ALTER ROLE', 'UPDATE ', 'DELETE FROM', 'pipelineConnect =', 'console.error(error)', 'console.log(url)'):
            self.assertNotIn(forbidden, text)
