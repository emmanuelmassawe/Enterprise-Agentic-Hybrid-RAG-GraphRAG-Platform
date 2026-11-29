"""R2 object store adapter (agent.md §3.6, §6.3, §7.2 stage 1).

R2 is S3-compatible, so this is a thin boto3 client against the account's
`https://{account_id}.r2.cloudflarestorage.com` endpoint. boto3 is
synchronous, so every call goes through `asyncio.to_thread` — the worker must
keep heartbeating while a 50 MB object downloads (§7.1, §7.3).

Only whole objects are read here: ingestion needs the bytes to parse them, but
nothing in this module ever logs them (§0.1 rule 7).
"""

from __future__ import annotations

import asyncio
from typing import Any

import boto3
from botocore.config import Config as BotoConfig
from mypy_boto3_s3 import S3Client

from ingest_graph.domain.errors import IngestError, IngestErrorCode


def _r2_endpoint(account_id: str) -> str:
    return f"https://{account_id}.r2.cloudflarestorage.com"


def _build_client(
    *, account_id: str, access_key_id: str, secret_access_key: str, region: str
) -> S3Client:
    """S3 client pointed at this account's R2 endpoint (§3.6)."""
    config = BotoConfig(
        signature_version="s3v4",
        # R2 does not implement S3 checksum validation the same way; asking for
        # it makes some SDK/endpoint combinations reject the call.
        request_checksum_calculation="when_required",  # type: ignore[arg-type]
        response_checksum_validation="when_required",  # type: ignore[arg-type]
        retries={"max_attempts": 3, "mode": "standard"},
        connect_timeout=10,
        read_timeout=120,
    )
    # boto3-stubs declares an overload per AWS service and only the S3 stubs are
    # installed, so pyright sees the overloaded member as partially unknown even
    # though the literal "s3" selects `S3Client`.
    return boto3.client(  # pyright: ignore[reportUnknownMemberType]
        "s3",
        endpoint_url=_r2_endpoint(account_id),
        aws_access_key_id=access_key_id,
        aws_secret_access_key=secret_access_key,
        region_name=region,
        config=config,
    )


class R2ObjectStore:
    """`ObjectStore` port over the R2 S3 API."""

    def __init__(
        self,
        *,
        account_id: str,
        access_key_id: str,
        secret_access_key: str,
        bucket: str,
        region: str = "auto",
        client: S3Client | None = None,
    ) -> None:
        self._bucket = bucket
        self._client: S3Client = client or _build_client(
            account_id=account_id,
            access_key_id=access_key_id,
            secret_access_key=secret_access_key,
            region=region,
        )

    async def get(self, key: str) -> bytes:
        try:
            response = await asyncio.to_thread(
                self._client.get_object, Bucket=self._bucket, Key=key
            )
        except Exception as exc:  # mapped to a typed code below
            raise IngestError(
                IngestErrorCode.INTERNAL,
                f"R2 GET failed for key prefix {key.split('/')[0]}: {type(exc).__name__}",
                stage="fetch",
            ) from exc
        body: Any = response["Body"]
        data = await asyncio.to_thread(body.read)
        if not isinstance(data, (bytes, bytearray)):
            raise IngestError(
                IngestErrorCode.INTERNAL, "R2 returned a non-bytes body", stage="fetch"
            )
        return bytes(data)

    async def put(self, key: str, data: bytes, content_type: str) -> None:
        try:
            await asyncio.to_thread(
                self._client.put_object,
                Bucket=self._bucket,
                Key=key,
                Body=data,
                ContentType=content_type,
            )
        except Exception as exc:  # artifact writes must not kill a job
            raise IngestError(
                IngestErrorCode.INTERNAL,
                f"R2 PUT failed: {type(exc).__name__}",
                stage="parse",
            ) from exc
