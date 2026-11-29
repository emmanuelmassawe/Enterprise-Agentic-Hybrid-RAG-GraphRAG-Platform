"""Service-to-service auth for graph-api (agent.md §5.4, §12.2).

Every request must present BOTH:
1. Cloudflare Access service token (CF-Access-Client-Id/Secret headers), and
2. A signed JWT (HS256, aud=graph-api, exp ≤ 60 s) minted by the api Worker.

In ENVIRONMENT=dev the Access check is skipped (no Access in local dev),
but the JWT check still applies. In prod both are mandatory (fail closed).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time

from fastapi import Depends, Header, HTTPException, Request

from ingest_graph.config import Settings, load_settings


def _b64url_decode(data: str) -> bytes:
    data += "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data)


def verify_internal_jwt(token: str, settings: Settings) -> dict[str, object]:
    """Verify HS256 JWT (header.payload.signature, base64url)."""
    secret = settings.internal_jwt_secret
    if not secret:
        raise HTTPException(status_code=503, detail="internal JWT not configured")
    parts = token.split(".")
    if len(parts) != 3:
        raise HTTPException(status_code=401, detail="malformed token")
    header_b64, payload_b64, sig_b64 = parts
    expected = hmac.new(
        secret.encode(), f"{header_b64}.{payload_b64}".encode(), hashlib.sha256
    ).digest()
    try:
        provided = _b64url_decode(sig_b64)
    except ValueError as exc:
        raise HTTPException(status_code=401, detail="invalid token encoding") from exc
    if not hmac.compare_digest(expected, provided):
        raise HTTPException(status_code=401, detail="invalid token signature")
    try:
        payload = json.loads(_b64url_decode(payload_b64))
    except ValueError as exc:
        raise HTTPException(status_code=401, detail="invalid token payload") from exc
    now = int(time.time())
    exp = payload.get("exp")
    if not isinstance(exp, int) or exp < now:
        raise HTTPException(status_code=401, detail="token expired")
    if exp - now > settings.internal_jwt_ttl_s + 5:
        raise HTTPException(status_code=401, detail="token lifetime too long")
    if payload.get("aud") != settings.internal_jwt_audience:
        raise HTTPException(status_code=401, detail="wrong audience")
    return payload


async def require_service_auth(
    request: Request,
    settings: Settings = Depends(load_settings),
    authorization: str | None = Header(default=None),
    cf_access_client_id: str | None = Header(default=None),
    cf_access_client_secret: str | None = Header(default=None),
) -> dict[str, object]:
    """FastAPI dependency: Access token + signed JWT."""
    if settings.environment != "dev" and (
        not settings.cf_access_client_id
        or cf_access_client_id != settings.cf_access_client_id
        or cf_access_client_secret != settings.cf_access_client_secret
    ):
        raise HTTPException(status_code=403, detail="invalid access token")
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="missing bearer token")
    payload = verify_internal_jwt(authorization[len("Bearer ") :], settings)
    # Bind the JWT tenant to the gateway-set header (defense in depth).
    tenant_header = request.headers.get("x-tenant-id")
    if tenant_header and payload.get("tenant_id") not in (None, tenant_header):
        raise HTTPException(status_code=403, detail="tenant mismatch")
    return payload
