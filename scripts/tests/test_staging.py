"""No network/credentials: staging config, role migration and deployment safety."""
import json
import contextlib
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import staging_config as config  # noqa: E402
import staging_migrate as migrate  # noqa: E402
import staging_deploy as deploy  # noqa: E402


def fixture():
    return {
        "CLOUDFLARE_ACCOUNT_ID": "a" * 32, "STAGING_CACHE_KV_ID": "b" * 32,
        "STAGING_FLAGS_KV_ID": "c" * 32, "CLERK_ISSUER": "https://synthetic.clerk.accounts.dev",
        "CLERK_JWKS_URL": "https://synthetic.clerk.accounts.dev/.well-known/jwks.json",
        "AI_GATEWAY_BASE_URL": "https://gateway.ai.cloudflare.com/v1/" + "a" * 32 + "/platform-staging",
        "STAGING_LLM_TIER": "free", "STAGING_NEON_HOST": "ep-staging.us-east-2.aws.neon.tech",
        "STAGING_NEON_DATABASE": "neondb",
        "STAGING_DATABASE_OWNER_URL": "postgresql://neondb_owner:synthetic-owner@ep-staging.us-east-2.aws.neon.tech/neondb?sslmode=require",
        "STAGING_APP_DB_PASSWORD": "synthetic-long-app-password-123456789",
        "STAGING_DATABASE_URL": "postgresql://app_user:synthetic-long-app-password-123456789@ep-staging.us-east-2.aws.neon.tech/neondb?sslmode=require",
        "GATEWAY_SIGNING_SECRET": "synthetic-long-signing-secret-123456789",
        "R2_ACCESS_KEY_ID": "synthetic-r2-key", "R2_SECRET_ACCESS_KEY": "synthetic-r2-secret",
        "GEMINI_API_KEY": "synthetic-provider-key", "CLOUDFLARE_API_TOKEN": "synthetic-deploy-token",
        "STAGING_DEPLOY_CONFIRM": "DEPLOY_SYNTHETIC_STAGING",
        "STAGING_MIGRATION_CONFIRM": "MIGRATE_STAGING_ONLY",
        "PATH": os.environ["PATH"],
    }


class StagingConfigSafety(unittest.TestCase):
    def test_only_nonsecret_staging_config_and_private_api(self):
        env = fixture()
        docs = config.render(env)
        serialized = json.dumps(docs)
        for key in ("STAGING_DATABASE_URL", "STAGING_DATABASE_OWNER_URL", "GATEWAY_SIGNING_SECRET", "GEMINI_API_KEY", "CLOUDFLARE_API_TOKEN", "R2_SECRET_ACCESS_KEY"):
            self.assertNotIn(env[key], serialized)
        api, gateway = docs["api"], docs["gateway"]
        self.assertFalse(api["workers_dev"])
        self.assertFalse(api["preview_urls"])
        self.assertEqual(api["routes"], [])
        self.assertTrue(gateway["workers_dev"])
        self.assertFalse(gateway["preview_urls"])
        self.assertEqual(gateway["services"][0]["service"], api["name"])
        self.assertEqual(api["triggers"]["crons"], ["23 2 * * *"])
        self.assertEqual({c["queue"] for c in api["queues"]["consumers"]}, {"events", "webhooks"})
        self.assertEqual(api["vars"]["ENVIRONMENT"], "staging")
        self.assertEqual(gateway["vars"]["ENVIRONMENT"], "staging")
        self.assertEqual(gateway["ratelimits"][0]["name"], "RATE_LIMITER")

    def test_staging_uses_provider_plan_limits_without_paid_custom_overrides(self):
        for name, doc in config.render(fixture()).items():
            with self.subTest(worker=name):
                # No cpu_ms/subrequests overrides: Free plan rejects custom CPU
                # limits; provider account/plan quotas remain in force.
                self.assertNotIn("limits", doc)
                self.assertEqual(doc["vars"]["ENVIRONMENT"], "staging")
                self.assertFalse(doc["preview_urls"])
        api = config.render(fixture())["api"]
        self.assertFalse(api["workers_dev"])
        self.assertEqual(api["routes"], [])
        self.assertEqual(api["vars"]["RERANKER_ADAPTER"], "noop")
        # STAGING_LLM_TIER is a separate provider/data-handling setting, not
        # Workers billing and must not reintroduce paid custom CPU limits.
        self.assertNotIn("limits", config.render({**fixture(), "STAGING_LLM_TIER": "paid"})["api"])

    def test_refuses_placeholders_urls_wildcards_and_inconsistent_targets(self):
        for key, value in [("CLOUDFLARE_ACCOUNT_ID", "0" * 32), ("STAGING_CACHE_KV_ID", "placeholder"),
                           ("STAGING_FLAGS_KV_ID", "b" * 32), ("STAGING_LLM_TIER", "dev"),
                           ("CLERK_ISSUER", "http://issuer.invalid"), ("CLERK_JWKS_URL", "https://other.invalid/.well-known/jwks.json"),
                           ("AI_GATEWAY_BASE_URL", "https://evil.invalid"), ("CORS_ALLOWED_ORIGINS", "*"),
                           ("MAINTENANCE_TENANT_IDS", "not-uuid")]:
            with self.subTest(key=key):
                with self.assertRaises(ValueError):
                    config.render({**fixture(), key: value})

    def test_expected_neon_target_tls_and_safe_app_credentials(self):
        env = fixture()
        app = migrate.connection(env, application=True)
        self.assertEqual(app["PGUSER"], "app_user")
        self.assertEqual(app["PGPASSWORD"], env["STAGING_APP_DB_PASSWORD"])
        self.assertNotIn("DATABASE_URL", app)
        for key, value in [("STAGING_NEON_HOST", "ep-production.us-east-2.aws.neon.tech"),
                           ("STAGING_NEON_DATABASE", "other-db"), ("STAGING_APP_DB_PASSWORD", "short"),
                           ("STAGING_DATABASE_OWNER_URL", env["STAGING_DATABASE_OWNER_URL"].replace("require", "disable")),
                           ("STAGING_DATABASE_OWNER_URL", env["STAGING_DATABASE_OWNER_URL"] + "&options=bad"),
                           ("STAGING_DATABASE_OWNER_URL", env["STAGING_DATABASE_OWNER_URL"].replace("neondb_owner", "app_user"))]:
            with self.subTest(key=key):
                with self.assertRaises(ValueError):
                    migrate.connection({**env, key: value})

    def test_deploy_rejects_owner_login_and_bad_app_connections(self):
        env = fixture()
        for url in [env["STAGING_DATABASE_OWNER_URL"], env["STAGING_DATABASE_URL"].replace("require", "disable"),
                    env["STAGING_DATABASE_URL"].replace("ep-staging.", "ep-other."),
                    env["STAGING_DATABASE_URL"] + "&options=bad"]:
            with self.assertRaises(ValueError):
                deploy.secrets({**env, "STAGING_DATABASE_URL": url})
        self.assertNotIn("STAGING_DATABASE_OWNER_URL", json.dumps(deploy.secrets(env)))

    def test_psql_has_no_secret_argv_no_rc_and_no_diagnostics(self):
        env = migrate.connection(fixture())
        with patch.object(migrate.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as run:
            migrate.run_gate("synthetic", migrate.FINALIZE, env)
        argv = run.call_args.args[0]
        self.assertIn("-X", argv)
        self.assertNotIn(env["PGPASSWORD"], str(argv))
        self.assertEqual(run.call_args.kwargs["stderr"], subprocess.DEVNULL)
        self.assertNotIn("shell", run.call_args.kwargs)
        self.assertIn("\\getenv staging_password STAGING_APP_DB_PASSWORD", run.call_args.kwargs["input"])
        self.assertIn("NOBYPASSRLS", migrate.PREPARE)
        self.assertIn("NOLOGIN", migrate.PREPARE)
        self.assertIn("rolbypassrls", migrate.ROLE_CHECK)
        self.assertIn("pg_auth_members", migrate.ROLE_CHECK)

    def test_migration_stops_on_failure_without_printing_raw_output(self):
        with tempfile.TemporaryDirectory() as temp:
            executable = Path(temp) / "psql"
            executable.write_text('#!/bin/sh\necho "private owner password" >&2\nexit 1\n')
            executable.chmod(0o700)
            env = {**os.environ, **fixture(), "PATH": temp + ":" + os.environ["PATH"]}
            result = subprocess.run([sys.executable, str(ROOT / "scripts/staging_migrate.py")], env=env, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("private owner password", result.stdout + result.stderr)
        self.assertNotIn("synthetic-owner", result.stdout + result.stderr)
        self.assertIn("START: Owner connection (read-only SELECT 1)", result.stdout)
        self.assertNotIn("START: Existing role safety", result.stdout)
        self.assertIn("psql execution failed", result.stderr)

    def test_migration_requires_confirmation_before_any_psql(self):
        with patch.dict(os.environ, {**fixture(), "STAGING_MIGRATION_CONFIRM": "wrong"}, clear=True), patch.object(migrate, "run_gate") as run:
            with self.assertRaises(SystemExit):
                migrate.main()
            run.assert_not_called()

    def test_migration_orders_role_schema_password_and_actual_login_checks(self):
        with patch.dict(os.environ, fixture(), clear=True), patch.object(migrate, "run_gate") as run:
            with contextlib.redirect_stdout(io.StringIO()):
                migrate.main()
        calls = run.call_args_list
        self.assertEqual(calls[0].args[1], "SELECT 1;")
        self.assertEqual(calls[1].args[1], migrate.PREPARE)
        self.assertEqual(calls[-2].args[1], migrate.FINALIZE_TRANSACTION)
        transaction = calls[-2].args[1]
        self.assertTrue(transaction.startswith("BEGIN;\n"))
        self.assertTrue(transaction.endswith("\nCOMMIT;\n"))
        self.assertLess(transaction.index(migrate.FINALIZE), transaction.index(migrate.SCHEMA_CONTRACT))
        self.assertIn("IF NOT r.rolcanlogin", transaction)
        self.assertEqual(sum(migrate.SCHEMA_CONTRACT in c.args[1] for c in calls), 1)
        self.assertEqual(calls[-1].args[1], migrate.APP_CHECK)
        self.assertEqual(calls[-1].args[2]["PGUSER"], "app_user")
        self.assertFalse(any("seed_two_tenants" in c.args[1] for c in calls))

    def test_failed_atomic_contract_does_not_attempt_application_login(self):
        def check(label, text, env):
            if text == migrate.FINALIZE_TRANSACTION:
                raise migrate.GateFailure("database SQL gate failed")
        with patch.dict(os.environ, fixture(), clear=True), patch.object(migrate, "run_gate", side_effect=check) as run:
            with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit):
                migrate.main()
        self.assertEqual(run.call_args_list[-1].args[1], migrate.FINALIZE_TRANSACTION)
        self.assertFalse(any(c.args[1] == migrate.APP_CHECK for c in run.call_args_list))

    def test_validation_diagnostics_are_actionable_and_never_echo_inputs(self):
        env = fixture()
        owner = env["STAGING_DATABASE_OWNER_URL"]
        cases = [
            ("STAGING_DATABASE_OWNER_URL", "", "owner_missing"),
            ("STAGING_DATABASE_OWNER_URL", "psql '" + owner + "'", "owner_format"),
            ("STAGING_DATABASE_OWNER_URL", owner + "\n", "owner_format"),
            ("STAGING_DATABASE_OWNER_URL", owner.replace("ep-staging.", "ep-other."), "owner_host"),
            ("STAGING_DATABASE_OWNER_URL", owner.replace("/neondb?", "/other?"), "owner_database"),
            ("STAGING_DATABASE_OWNER_URL", owner.replace("neondb_owner", "app_user"), "owner_credentials"),
            ("STAGING_DATABASE_OWNER_URL", owner.replace("/neondb?", ":nonsense/neondb?"), "owner_format"),
            ("STAGING_DATABASE_OWNER_URL", owner.replace("/neondb?", ":1234/neondb?"), "owner_port"),
            ("STAGING_DATABASE_OWNER_URL", owner.replace("require", "disable"), "owner_tls"),
            ("STAGING_DATABASE_OWNER_URL", owner + "&options=private-value", "owner_options"),
            ("STAGING_DATABASE_OWNER_URL", owner + "&channel_binding=", "owner_options"),
            ("STAGING_DATABASE_OWNER_URL", owner + "&sslmode=require", "owner_tls"),
            ("STAGING_APP_DB_PASSWORD", "private-short-password", "app_password_short"),
            ("STAGING_APP_DB_PASSWORD", "synthetic-owner", "app_password_short"),
            ("STAGING_NEON_HOST", "https://ep-staging.us-east-2.aws.neon.tech", "host"),
            ("STAGING_NEON_DATABASE", "", "database"),
        ]
        for key, value, code in cases:
            with self.subTest(code=code, key=key), patch.dict(os.environ, {**env, key: value}, clear=True), patch.object(migrate, "run_gate") as run:
                with self.assertRaises(SystemExit) as error:
                    migrate.main()
                run.assert_not_called()
                message = str(error.exception)
                self.assertIn(migrate.VALIDATION_ERRORS[code], message)
                self.assertIn("No database commands were run", message)
                for secret in (owner, "synthetic-owner", "private-short-password", "private-value", env["STAGING_APP_DB_PASSWORD"]):
                    self.assertNotIn(secret, message)

    def test_application_password_reports_exact_rule_without_db_or_secret_echo(self):
        from urllib.parse import quote
        env = fixture()
        long_owner = "synthetic-owner-password-with-special-#-characters-123456789"
        env["STAGING_DATABASE_OWNER_URL"] = env["STAGING_DATABASE_OWNER_URL"].replace(
            "synthetic-owner", quote(long_owner, safe=""))
        cases = [
            (None, "app_password_missing"), ("", "app_password_missing"),
            ("private-short", "app_password_short"),
            ("x" * 31, "app_password_short"),
            ("private-long-password-with-CR-123456789\r", "app_password_control"),
            ("private-long-password-with-LF-123456789\n", "app_password_control"),
            ("private-long-password-with-NUL-123456789\x00", "app_password_control"),
            ("short\n", "app_password_control"),
            ("change-me-in-ci-only", "app_password_placeholder"),
            (long_owner, "app_password_owner"),
        ]
        for password, code in cases:
            values = {**env, "STAGING_APP_DB_PASSWORD": password}
            if password is None:
                del values["STAGING_APP_DB_PASSWORD"]
            with self.subTest(code=code):
                # os.environ cannot hold NUL; test that input directly first.
                with self.assertRaises(migrate.ValidationFailure) as error:
                    migrate.connection(values)
                self.assertEqual(error.exception.code, code)
                self.assertNotIn(long_owner, str(error.exception))
                if password and "\x00" in password:
                    continue
                with patch.dict(os.environ, values, clear=True), patch.object(migrate, "run_gate") as run:
                    output = io.StringIO()
                    with contextlib.redirect_stdout(output), self.assertRaises(SystemExit) as failure:
                        migrate.main()
                    run.assert_not_called()
                    self.assertIn(migrate.VALIDATION_ERRORS[code], str(failure.exception))
                    self.assertIn("No database commands were run", str(failure.exception))
                    combined = output.getvalue() + str(failure.exception)
                    self.assertNotIn(long_owner, combined)
                    self.assertNotIn(env["STAGING_DATABASE_OWNER_URL"], combined)
                    self.assertNotIn("private-", combined)

    def test_valid_application_password_is_not_trimmed_or_encoded_by_validator(self):
        for password in ("x" * 32, "synthetic special # percent % spaces " * 2):
            env = {**fixture(), "STAGING_APP_DB_PASSWORD": password}
            self.assertEqual(migrate.connection(env, application=True)["PGPASSWORD"], password)

    def test_gate_diagnostics_use_only_fixed_psql_exit_categories(self):
        for code, expected in [(1, "psql execution failed"), (2, "database connection failed"), (3, "database SQL gate failed")]:
            with self.subTest(code=code), patch.object(migrate.subprocess, "run", return_value=subprocess.CompletedProcess([], code, stderr="private-password")):
                with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(migrate.GateFailure) as error:
                    migrate.run_gate("synthetic", "SELECT 1;", {})
                self.assertIn(expected, str(error.exception))
                self.assertNotIn("private-password", str(error.exception))

    def test_missing_client_timeout_and_unexpected_errors_do_not_leak(self):
        for failure, expected in [
            (FileNotFoundError("private-data"), "psql client is not installed"),
            (subprocess.TimeoutExpired(["private-command"], 600, stderr="private-data"), "database gate timed out"),
            (RuntimeError("private-data"), "raw database diagnostics withheld"),
        ]:
            with self.subTest(expected=expected), patch.dict(os.environ, fixture(), clear=True), patch.object(migrate.subprocess, "run", side_effect=failure):
                with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as error:
                    migrate.main()
                self.assertIn(expected, str(error.exception))
                self.assertNotIn("private-data", str(error.exception))
                self.assertNotIn("private-command", str(error.exception))

    def test_later_gate_failure_stops_before_password_and_login(self):
        def check(label, text, env):
            if text == migrate.PREPARE:
                raise migrate.GateFailure("database SQL gate failed")
        with patch.dict(os.environ, fixture(), clear=True), patch.object(migrate, "run_gate", side_effect=check) as run:
            with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as error:
                migrate.main()
        self.assertEqual(len(run.call_args_list), 2)
        self.assertIn("earlier gates may have committed changes", str(error.exception))

    def test_deploy_validation_errors_are_specific_without_secret_values(self):
        env = fixture()
        url = env["STAGING_DATABASE_URL"]
        cases = [
            ("GATEWAY_SIGNING_SECRET", "private-short", "GATEWAY_SIGNING_SECRET must have at least 32"),
            ("STAGING_DATABASE_URL", "", "STAGING_DATABASE_URL is missing"),
            ("STAGING_DATABASE_URL", "psql '" + url + "'", "URI only"),
            ("STAGING_DATABASE_URL", url.replace("app_user", "neondb_owner"), "username must be app_user"),
            ("STAGING_DATABASE_URL", url.replace("ep-staging.", "ep-other."), "direct STAGING_NEON_HOST"),
            ("STAGING_DATABASE_URL", url.replace("/neondb?", "/other?"), "database must match"),
            ("STAGING_DATABASE_URL", url.replace("require", "disable"), "requires sslmode"),
            ("STAGING_DATABASE_URL", url + "&options=private-option", "query allows only"),
            ("STAGING_DATABASE_URL", url + "&channel_binding=", "query allows only"),
            ("STAGING_DATABASE_URL", url.replace("/neondb?", ":bad/neondb?"), "invalid URI"),
            ("STAGING_DATABASE_URL", url.replace(env["STAGING_APP_DB_PASSWORD"], "private-short"), "app password of at least 32"),
            ("CLOUDFLARE_API_TOKEN", "", "CLOUDFLARE_API_TOKEN is missing"),
            ("R2_SECRET_ACCESS_KEY", "", "R2_SECRET_ACCESS_KEY is missing"),
            ("STAGING_LLM_TIER", "invalid", "staging config invalid"),
        ]
        for key, value, expected in cases:
            with self.subTest(key=key, expected=expected), patch.dict(os.environ, {**env, key: value}, clear=True), patch.object(deploy, "run_gate") as gate, patch.object(deploy.subprocess, "run") as run:
                output = io.StringIO()
                with contextlib.redirect_stdout(output), self.assertRaises(SystemExit) as error:
                    deploy.main()
                gate.assert_not_called()
                run.assert_not_called()
                self.assertIn(expected, str(error.exception))
                self.assertIn("No database commands or Cloudflare deployments were run", str(error.exception))
                combined = output.getvalue() + str(error.exception)
                for secret in (url, "private-short", "private-option", env["GATEWAY_SIGNING_SECRET"], env["CLOUDFLARE_API_TOKEN"]):
                    self.assertNotIn(secret, combined)

    def test_deploy_main_distinguishes_preflight_from_possible_partial_deploy(self):
        for failure, expected in [
            (migrate.GateFailure("database connection failed"), "No Cloudflare deployment was attempted"),
            (subprocess.CalledProcessError(1, ["private-command"], stderr="private-output"), "Private API may already be updated"),
        ]:
            with self.subTest(expected=expected), patch.object(deploy, "deploy", side_effect=failure):
                with self.assertRaises(SystemExit) as error:
                    deploy.main()
                self.assertIn(expected, str(error.exception))
                self.assertNotIn("private-command", str(error.exception))
                self.assertNotIn("private-output", str(error.exception))

    def test_deploy_secrets_are_version_bound_private_and_removed(self):
        seen = []
        with patch.object(deploy, "run_gate"), patch.object(deploy.subprocess, "run") as run:
            def observe(argv, **kwargs):
                self.assertNotIn("STAGING_DATABASE_OWNER_URL", kwargs["env"])
                self.assertNotIn("STAGING_DATABASE_URL", kwargs["env"])
                self.assertNotIn(fixture()["GEMINI_API_KEY"], str(argv))
                if "--secrets-file" in argv:
                    path = Path(argv[argv.index("--secrets-file") + 1])
                    self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                    data = json.loads(path.read_text())
                    self.assertIn("GATEWAY_SIGNING_SECRET", data)
                    seen.append(path)
                return subprocess.CompletedProcess(argv, 0)
            run.side_effect = observe
            with contextlib.redirect_stdout(io.StringIO()):
                deploy.deploy(fixture())
        self.assertEqual(len(seen), 2)
        self.assertTrue(all(not path.exists() for path in seen))
        calls = run.call_args_list
        self.assertTrue(all("--dry-run" in c.args[0] for c in calls[:2]))
        self.assertTrue(all("--secrets-file" in c.args[0] for c in calls[2:]))
        self.assertTrue(str(calls[2].kwargs["cwd"]).endswith("apps/api"))
        self.assertTrue(str(calls[3].kwargs["cwd"]).endswith("apps/gateway"))

    def test_provider_output_maps_to_fixed_categories_without_leaking(self):
        for raw, expected in [
            ("private-token [code: 10000] private-url", "authorization rejected"),
            ("private-password [code: 10021]", "Worker validation rejected"),
            ("cpu_ms is only supported on a paid plan private-key", "CPU limit may require"),
            ("Queues permission denied private-key", "Queues permission may be missing"),
            ("private-key unknown [code: 98765]", "no recognized safe error category"),
        ]:
            with self.subTest(expected=expected):
                summary = deploy.provider_summary(raw)
                self.assertIn(expected, summary)
                self.assertNotIn("private-", summary)
                self.assertNotIn("98765", summary)

    def test_api_provider_failure_stops_gateway_and_cleans_secret_file(self):
        paths = []
        def observe(argv, **kwargs):
            if "--secrets-file" in argv:
                paths.append(Path(argv[argv.index("--secrets-file") + 1]))
                self.assertEqual(paths[-1].stat().st_mode & 0o777, 0o600)
                return subprocess.CompletedProcess(argv, 1, stdout="private-secret [code: 10000]")
            return subprocess.CompletedProcess(argv, 0, stdout="private-dryrun-output")
        with patch.object(deploy, "run_gate"), patch.object(deploy.subprocess, "run", side_effect=observe) as run:
            with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(deploy.WranglerFailure) as error:
                deploy.deploy(fixture())
        self.assertIn("authorization rejected", str(error.exception))
        self.assertNotIn("private-secret", str(error.exception))
        self.assertEqual(len(run.call_args_list), 3)
        self.assertEqual(len(paths), 1)
        self.assertFalse(paths[0].exists())
        kwargs = run.call_args.kwargs
        self.assertFalse(kwargs["check"])
        self.assertEqual(kwargs["stdout"], subprocess.PIPE)
        self.assertEqual(kwargs["stderr"], subprocess.STDOUT)
        self.assertEqual(kwargs["env"]["WRANGLER_WRITE_LOGS"], "false")

    def test_wrangler_timeout_and_missing_client_hide_raw_details(self):
        for failure in [subprocess.TimeoutExpired(["private-command"], 300, output="private-output"), FileNotFoundError("private-path")]:
            with patch.object(deploy.subprocess, "run", side_effect=failure):
                with self.assertRaises(deploy.WranglerFailure) as error:
                    deploy.run_wrangler([], cwd=ROOT, env={}, timeout=300)
                self.assertNotIn("private-", str(error.exception))

    def test_wrangler_main_preserves_partial_mutation_warning(self):
        with patch.object(deploy, "deploy", side_effect=deploy.WranglerFailure("Cloudflare authorization rejected")):
            with self.assertRaises(SystemExit) as error:
                deploy.main()
        self.assertIn("authorization rejected", str(error.exception))
        self.assertIn("resources may already be updated", str(error.exception))

    def test_deploy_does_not_mutate_cloudflare_if_preflight_fails(self):
        with patch.object(deploy, "run_gate", side_effect=RuntimeError("db unavailable")), patch.object(deploy.subprocess, "run") as run:
            with self.assertRaises(RuntimeError):
                deploy.deploy(fixture())
            run.assert_not_called()

    def test_workflows_are_main_only_protected_manual_and_serialized(self):
        for name in ("staging-deploy.yml", "staging-migrations.yml"):
            text = (ROOT / ".github/workflows" / name).read_text()
            self.assertIn("workflow_dispatch:", text)
            self.assertIn("github.ref == 'refs/heads/main'", text)
            self.assertIn("environment: staging-evals", text)
            self.assertIn("group: staging-control-plane", text)
            self.assertIn("cancel-in-progress: false", text)
            self.assertNotIn("pull_request_target", text)
            self.assertNotIn("upload-artifact", text)
        self.assertNotIn("STAGING_DATABASE_OWNER_URL", (ROOT / ".github/workflows/staging-deploy.yml").read_text())


if __name__ == "__main__":
    unittest.main()
