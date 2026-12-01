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
from staging_migrate import APP_CHECK, ROLE_CHECK, run_gate


def secrets(env):
    def need(key):
        value = env.get(key, "")
        if not value or "\x00" in value:
            raise ValueError("missing deployment secret")
        return value
    signing = need("GATEWAY_SIGNING_SECRET")
    if len(signing) < 32:
        raise ValueError("weak signing secret")
    app_url = need("STAGING_DATABASE_URL")
    url = urlsplit(app_url)
    q = parse_qs(url.query)
    if (url.scheme not in ("postgres", "postgresql") or url.hostname != need("STAGING_NEON_HOST")
            or "-pooler." in (url.hostname or "") or url.port not in (None, 5432)
            or unquote(url.username or "") != "app_user"
            or unquote(url.path[1:]) != need("STAGING_NEON_DATABASE") or url.fragment
            or set(q) - {"sslmode", "channel_binding"}
            or q.get("sslmode") not in (["require"], ["verify-full"])
            or ("channel_binding" in q and q["channel_binding"] != ["require"])
            or len(unquote(url.password or "")) < 32):
        raise ValueError("invalid staging application connection")
    api = {"DATABASE_URL": app_url, "GATEWAY_SIGNING_SECRET": signing,
           "R2_ACCESS_KEY_ID": need("R2_ACCESS_KEY_ID"),
           "R2_SECRET_ACCESS_KEY": need("R2_SECRET_ACCESS_KEY"),
           "GEMINI_API_KEY": need("GEMINI_API_KEY")}
    return {"api": api, "gateway": {"GATEWAY_SIGNING_SECRET": signing}}


def deploy(env):
    if env.get("STAGING_DEPLOY_CONFIRM") != "DEPLOY_SYNTHETIC_STAGING":
        raise ValueError("confirmation required")
    configs = render(env)
    values = secrets(env)
    token = env.get("CLOUDFLARE_API_TOKEN", "")
    if not token:
        raise ValueError("deployment token required")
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
                subprocess.run(command, cwd=cwd, env=child, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, check=True, timeout=180)
                print(f"PASS: staging {name} {label}", flush=True)
        for name in ("api", "gateway"):
            path = private / f"{name}-secrets.json"
            path.touch(mode=0o600)
            path.write_text(json.dumps(values[name]))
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
    except Exception:
        raise SystemExit("FAIL: staging deployment stopped; raw diagnostics withheld. Private API may already be updated; inspect deployment status before retry. No automatic rollback or acceptance claimed.") from None


if __name__ == "__main__":
    main()
