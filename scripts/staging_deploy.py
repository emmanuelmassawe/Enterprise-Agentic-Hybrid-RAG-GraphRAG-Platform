#!/usr/bin/env python3
"""Deploy explicit staging profiles; secrets are JSON files in a private temp dir.

Wrangler 4 deploy --secrets-file attaches secrets to the uploaded Worker version,
so the gateway is never deployed as a dev-auth/unconfigured public placeholder.
No raw Wrangler/provider diagnostics or secret files become artifacts.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import parse_qs, unquote, urlsplit

from staging_config import ROOT, render
from staging_migrate import APP_CHECK, ROLE_CHECK, GateFailure, run_gate


class DeployValidation(ValueError):
    """Only fixed reviewed messages, never secret values or parser errors."""


def secrets(env):
    def need(key):
        value = env.get(key, "")
        if not value or "\x00" in value:
            raise DeployValidation(f"{key} is missing, empty or contains NUL")
        return value
    signing = need("GATEWAY_SIGNING_SECRET")
    if len(signing) < 32:
        raise DeployValidation("GATEWAY_SIGNING_SECRET must have at least 32 characters")
    app_url = need("STAGING_DATABASE_URL")
    if any(c.isspace() for c in app_url) or any(c in app_url for c in ("'", '\"')):
        raise DeployValidation("STAGING_DATABASE_URL must be a URI only, without psql wrapper, quotes or whitespace")
    try:
        url = urlsplit(app_url)
        host, port = url.hostname, url.port
        q = parse_qs(url.query, keep_blank_values=True, strict_parsing=True)
    except ValueError:
        raise DeployValidation("STAGING_DATABASE_URL has invalid URI, port or query syntax") from None
    if url.scheme not in ("postgres", "postgresql") or url.fragment:
        raise DeployValidation("STAGING_DATABASE_URL requires a PostgreSQL URI with no fragment; percent-encode password characters")
    if host != need("STAGING_NEON_HOST") or "-pooler." in (host or ""):
        raise DeployValidation("STAGING_DATABASE_URL must match the direct STAGING_NEON_HOST, not a pooler endpoint")
    if port not in (None, 5432):
        raise DeployValidation("STAGING_DATABASE_URL port must be 5432 or omitted")
    if unquote(url.username or "") != "app_user":
        raise DeployValidation("STAGING_DATABASE_URL username must be app_user, not the owner")
    if unquote(url.path[1:]) != need("STAGING_NEON_DATABASE"):
        raise DeployValidation("STAGING_DATABASE_URL database must match STAGING_NEON_DATABASE")
    if set(q) - {"sslmode", "channel_binding"} or any("" in values for values in q.values()):
        raise DeployValidation("STAGING_DATABASE_URL query allows only nonempty sslmode and channel_binding")
    if (q.get("sslmode") not in (["require"], ["verify-full"])
            or ("channel_binding" in q and q["channel_binding"] != ["require"])):
        raise DeployValidation("STAGING_DATABASE_URL requires sslmode=require or verify-full; channel_binding must be require if supplied")
    if len(unquote(url.password or "")) < 32:
        raise DeployValidation("STAGING_DATABASE_URL must contain the app password of at least 32 characters, percent-encoded correctly")
    api = {"DATABASE_URL": app_url, "GATEWAY_SIGNING_SECRET": signing,
           "R2_ACCESS_KEY_ID": need("R2_ACCESS_KEY_ID"),
           "R2_SECRET_ACCESS_KEY": need("R2_SECRET_ACCESS_KEY"),
           "GEMINI_API_KEY": need("GEMINI_API_KEY")}
    return {"api": api, "gateway": {"GATEWAY_SIGNING_SECRET": signing}}


def deploy(env):
    if env.get("STAGING_DEPLOY_CONFIRM") != "DEPLOY_SYNTHETIC_STAGING":
        raise DeployValidation("confirmation must be DEPLOY_SYNTHETIC_STAGING")
    print("START: staging non-secret configuration validation", flush=True)
    try:
        configs = render(env)
    except Exception:
        raise DeployValidation("staging config invalid; check Account/KV IDs, Clerk issuer/JWKS, AI Gateway URL, LLM tier and optional CORS/tenant UUIDs") from None
    print("PASS: staging non-secret configuration validation", flush=True)
    print("START: staging deployment secret validation", flush=True)
    values = secrets(env)
    token = env.get("CLOUDFLARE_API_TOKEN", "")
    if not token:
        raise DeployValidation("CLOUDFLARE_API_TOKEN is missing or empty")
    print("PASS: staging deployment secret validation (not authentication proof)", flush=True)
    # Independent read-only/non-mutating role/login gate on every deployment.
    # A workflow completion is not proof that this app password/role is safe now.
    url = urlsplit(values["api"]["DATABASE_URL"])
    db_env = {"PATH": env.get("PATH", "/usr/bin:/bin"), "PGHOST": url.hostname,
              "PGPORT": "5432", "PGUSER": "app_user", "PGPASSWORD": unquote(url.password or ""),
              "PGDATABASE": unquote(url.path[1:]), "PGSSLMODE": parse_qs(url.query)["sslmode"][0],
              "PGCHANNELBINDING": "require", "PGCONNECT_TIMEOUT": "20",
              "PGOPTIONS": "-c statement_timeout=15000 -c lock_timeout=5000"}
    run_gate("Deployment app_user login, privilege and RLS preflight", ROLE_CHECK + APP_CHECK, db_env)
    child = {key: env[key] for key in ("PATH", "HOME", "TMPDIR") if key in env}
    child.update(CI="true", WRANGLER_SEND_METRICS="false", WRANGLER_WRITE_LOGS="false", CLOUDFLARE_API_TOKEN=token,
                 CLOUDFLARE_ACCOUNT_ID=env["CLOUDFLARE_ACCOUNT_ID"])
    with tempfile.TemporaryDirectory(prefix="platform-staging-") as temp:
        private = Path(temp)
        for name in ("api", "gateway"):
            cwd = ROOT / "apps" / name
            path = cwd / "wrangler.staging.generated.json"
            path.write_text(json.dumps(configs[name], indent=2) + "\n")
            base = ["pnpm", "exec", "wrangler", "deploy", "--config", path.name, "--no-upload-source-maps"]
            for command, label in [(base + ["--dry-run", "--outdir", str(private / name)], "bundle dry run")]:
                print(f"START: staging {name} {label} (no deployment)", flush=True)
                subprocess.run(command, cwd=cwd, env=child, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, check=True, timeout=180)
                print(f"PASS: staging {name} {label}", flush=True)
        for name in ("api", "gateway"):
            path = private / f"{name}-secrets.json"
            path.touch(mode=0o600)
            path.write_text(json.dumps(values[name]))
            print(f"START: staging {name} deployment (Cloudflare mutation may begin)", flush=True)
            subprocess.run(["pnpm", "exec", "wrangler", "deploy", "--config", "wrangler.staging.generated.json",
                            "--secrets-file", str(path), "--no-upload-source-maps"],
                           cwd=ROOT / "apps" / name, env=child, check=True, timeout=300,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            path.unlink()
            print(f"PASS: deployed staging {name} with version-bound secrets", flush=True)
    print("Deployment commands passed. Verify gateway health, authenticated API/Neon and ingestion separately; not Phase-3 acceptance.")


def main():
    try:
        deploy(os.environ)
    except DeployValidation as error:
        raise SystemExit("FAIL: input validation: " + str(error)
                         + ". No database commands or Cloudflare deployments were run.") from None
    except GateFailure as error:
        raise SystemExit("FAIL: database preflight: " + str(error)
                         + ". No Cloudflare deployment was attempted.") from None
    except Exception:
        raise SystemExit("FAIL: staging deployment stopped; raw diagnostics withheld. Private API may already be updated; inspect deployment status before retry. No automatic rollback or acceptance claimed.") from None


if __name__ == "__main__":
    main()
