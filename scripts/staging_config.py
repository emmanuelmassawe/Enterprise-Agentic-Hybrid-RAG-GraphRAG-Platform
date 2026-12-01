#!/usr/bin/env python3
"""Render staging-only non-secret config; never serialize process env wholesale."""
import json
import os
from pathlib import Path
import re
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]


def required(env, key):
    value = env.get(key, "").strip()
    if not value:
        raise ValueError(f"missing {key}")
    return value


def https_url(value, *, origin=False):
    u = urlsplit(value)
    if (u.scheme != "https" or not u.hostname or u.username or u.password
            or u.query or u.fragment or (origin and u.path not in ("", "/"))):
        raise ValueError("invalid HTTPS config URL")
    return value.rstrip("/") if origin else value


def render(env):
    account = required(env, "CLOUDFLARE_ACCOUNT_ID")
    cache = required(env, "STAGING_CACHE_KV_ID")
    flags = required(env, "STAGING_FLAGS_KV_ID")
    if any(not re.fullmatch(r"[a-fA-F0-9]{32}", x) or int(x, 16) == 0 for x in (account, cache, flags)) or cache == flags:
        raise ValueError("invalid account/KV IDs")
    issuer = https_url(required(env, "CLERK_ISSUER"), origin=True)
    jwks = https_url(required(env, "CLERK_JWKS_URL"))
    if urlsplit(issuer).netloc != urlsplit(jwks).netloc or urlsplit(jwks).path != "/.well-known/jwks.json":
        raise ValueError("JWKS must match the Clerk issuer host and standard path")
    ai = https_url(required(env, "AI_GATEWAY_BASE_URL"))
    if ai != f"https://gateway.ai.cloudflare.com/v1/{account}/platform-staging":
        raise ValueError("expected this account's platform-staging AI Gateway base")
    cors = env.get("CORS_ALLOWED_ORIGINS", "").strip()
    if cors:
        cors = ",".join(https_url(x.strip(), origin=True) for x in cors.split(","))
    tier = required(env, "STAGING_LLM_TIER")
    if tier not in ("free", "paid"):
        raise ValueError("STAGING_LLM_TIER must be free or paid")
    api = json.loads((ROOT / "apps/api/wrangler.staging.jsonc").read_text())
    gateway = json.loads((ROOT / "apps/gateway/wrangler.staging.jsonc").read_text())
    api["account_id"] = gateway["account_id"] = account
    api["kv_namespaces"][0]["id"] = cache
    gateway["kv_namespaces"][0]["id"] = flags
    api["vars"].update(AI_GATEWAY_BASE_URL=ai, R2_ACCOUNT_ID=account, LLM_TIER=tier)
    gateway["vars"].update(CLERK_ISSUER=issuer, CLERK_JWKS_URL=jwks, CORS_ALLOWED_ORIGINS=cors)
    tenants = env.get("MAINTENANCE_TENANT_IDS", "").strip()
    if tenants:
        import uuid
        ids = list(dict.fromkeys(str(uuid.UUID(x.strip())) for x in tenants.split(",")))
        if len(ids) > 100:
            raise ValueError("too many maintenance tenants")
        api["vars"]["MAINTENANCE_TENANT_IDS"] = ",".join(ids)
    return {"api": api, "gateway": gateway}


def main():
    try:
        configs = render(os.environ)
        for name, config in configs.items():
            (ROOT / f"apps/{name}/wrangler.staging.generated.json").write_text(json.dumps(config, indent=2) + "\n")
    except Exception:
        # Never include values/URLs or nested parser errors in logs.
        raise SystemExit("Staging configuration invalid or incomplete; check documented Environment variables.") from None
    print("PASS: rendered staging-only Worker configs (no secrets)")


if __name__ == "__main__":
    main()
