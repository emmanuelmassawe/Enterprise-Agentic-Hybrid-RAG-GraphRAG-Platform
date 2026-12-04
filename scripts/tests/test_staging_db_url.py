"""Synthetic, offline URL construction/launcher tests. No real credentials."""
import contextlib
import io
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
from staging_db_url import application_database_url, DatabaseUrlInputError
import staging_db_probe as probe
import staging_deploy as deploy


def fixture():
    return {
        'GITHUB_REF': 'refs/heads/main', 'STAGING_DB_PROBE_CONFIRM': 'PROBE_STAGING_DATABASE_ONLY',
        'STAGING_DATABASE_URL_SOURCE': 'app_password',
        'STAGING_NEON_HOST': 'ep-synthetic.us-east-2.aws.neon.tech',
        'STAGING_NEON_DATABASE': 'neondb',
        'STAGING_APP_DB_PASSWORD': 'synthetic-password-longer-than-32-characters',
        'STAGING_DATABASE_URL': 'private-old-invalid-uri',
        'GATEWAY_SIGNING_SECRET': 'synthetic-signing-secret-longer-than-32',
        'R2_ACCESS_KEY_ID': 'synthetic-r2', 'R2_SECRET_ACCESS_KEY': 'synthetic-r2-secret',
        'GEMINI_API_KEY': 'synthetic-gemini',
        'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
    }


class CanonicalUrlTests(unittest.TestCase):
    def test_exactly_once_encoding_and_fixed_target_options(self):
        for suffix in ('%FF', '%2F', '@:#/?&=+\\\'"!*()', 'é雪', 'has spaces'):
            env = fixture()
            env['STAGING_APP_DB_PASSWORD'] += suffix
            url = application_database_url(env)
            parsed = urlsplit(url)
            self.assertEqual(unquote(parsed.password, errors='strict'), env['STAGING_APP_DB_PASSWORD'])
            self.assertEqual(parsed.username, 'app_user')
            self.assertEqual(parsed.hostname, env['STAGING_NEON_HOST'])
            self.assertEqual(parsed.port, 5432)
            self.assertEqual(parsed.query, 'sslmode=require&channel_binding=require')
            self.assertFalse(parsed.fragment)
            self.assertNotIn(' ', url)
            self.assertNotIn("'", url)
            self.assertNotIn('"', url)
        env['STAGING_NEON_DATABASE'] = 'synthetic/db%name'
        self.assertEqual(unquote(urlsplit(application_database_url(env)).path[1:]), env['STAGING_NEON_DATABASE'])

    def test_existing_url_default_preserved_and_unknown_modes_rejected(self):
        env = fixture()
        del env['STAGING_DATABASE_URL_SOURCE']
        self.assertEqual(application_database_url(env), env['STAGING_DATABASE_URL'])
        env['STAGING_DATABASE_URL_SOURCE'] = 'private-invalid-source'
        with self.assertRaises(DatabaseUrlInputError) as error:
            application_database_url(env)
        self.assertNotIn('private', str(error.exception))

    def test_invalid_raw_inputs_fail_without_values(self):
        for key, value in [
            ('STAGING_NEON_HOST', 'private-not-neon'),
            ('STAGING_NEON_HOST', 'ep-test-pooler.us-east-2.aws.neon.tech'),
            ('STAGING_NEON_DATABASE', ''), ('STAGING_NEON_DATABASE', 'private db'),
            ('STAGING_APP_DB_PASSWORD', ''), ('STAGING_APP_DB_PASSWORD', 'private-short'),
            ('STAGING_APP_DB_PASSWORD', 'change-me-in-ci-only'),
            ('STAGING_APP_DB_PASSWORD', 'private-long-password-123456789012345\n'),
            ('STAGING_APP_DB_PASSWORD', 'private-long-password-123456789012345\x00'),
            ('STAGING_APP_DB_PASSWORD', 'private-long-password-123456789012345\ud800'),
        ]:
            env = {**fixture(), key: value}
            with self.subTest(key=key), self.assertRaises(DatabaseUrlInputError) as error:
                application_database_url(env)
            self.assertNotIn('private', str(error.exception))

    def test_deployment_consumes_same_canonical_url_and_keeps_other_guards(self):
        env = fixture()
        self.assertEqual(deploy.secrets(env)['api']['DATABASE_URL'], application_database_url(env))
        env['STAGING_DATABASE_URL_SOURCE'] = 'existing_url'
        with self.assertRaises(deploy.DeployValidation):
            deploy.secrets(env)
        env = fixture()
        env['GATEWAY_SIGNING_SECRET'] = 'short'
        with self.assertRaises(deploy.DeployValidation):
            deploy.secrets(env)

    def test_launcher_forwards_only_canonical_url_to_node_without_logging_it(self):
        env = fixture()
        with patch.object(probe.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)) as run, contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(probe.run_probe(env), 0)
        args, kwargs = run.call_args
        self.assertEqual(args[0], ['pnpm', '--filter', '@platform/api', 'exec', 'tsx', 'scripts/staging-db-probe.ts'])
        self.assertEqual(kwargs['env']['STAGING_DATABASE_URL'], application_database_url(env))
        self.assertNotIn('STAGING_APP_DB_PASSWORD', kwargs['env'])
        self.assertNotIn('GATEWAY_SIGNING_SECRET', kwargs['env'])
        self.assertEqual(kwargs['timeout'], 150)
        self.assertNotIn('synthetic', output.getvalue())
        self.assertNotIn('private', output.getvalue())
        self.assertNotIn(application_database_url(env), str(args))

    def test_launcher_never_starts_child_on_guard_or_builder_failure(self):
        for patch_env in ({'GITHUB_REF': 'refs/heads/other'}, {'STAGING_DB_PROBE_CONFIRM': ''}, {'STAGING_APP_DB_PASSWORD': ''}):
            with patch.object(probe.subprocess, 'run') as run, contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(probe.run_probe({**fixture(), **patch_env}), 1)
            run.assert_not_called()

    def test_launcher_propagates_failure_safely(self):
        for failure in (FileNotFoundError('private-dsn'), subprocess.TimeoutExpired('private-command', 150)):
            with patch.object(probe.subprocess, 'run', side_effect=failure), contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertEqual(probe.run_probe(fixture()), 1)
            self.assertNotIn('private', output.getvalue())
        with patch.object(probe.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1)), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(probe.run_probe(fixture()), 1)

    def test_workflow_choices_are_opt_in_and_identical(self):
        for name in ('staging-deploy.yml', 'staging-db-probe.yml'):
            text = (ROOT / '.github/workflows' / name).read_text()
            for required in ('database_url_source:', 'default: existing_url', '- existing_url', '- app_password', 'STAGING_DATABASE_URL_SOURCE: ${{ inputs.database_url_source }}', 'STAGING_APP_DB_PASSWORD: ${{ secrets.STAGING_APP_DB_PASSWORD }}'):
                self.assertIn(required, text)
