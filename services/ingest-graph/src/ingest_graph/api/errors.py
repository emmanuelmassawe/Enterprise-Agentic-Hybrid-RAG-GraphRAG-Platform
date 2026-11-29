"""RFC 9457 problem+json errors (agent.md §11), mirroring @platform/contracts."""

from __future__ import annotations

from fastapi import Request
from fastapi.responses import JSONResponse


def problem(status: int, code: str, detail: str) -> JSONResponse:
    return JSONResponse(
        status_code=status,
        content={
            "type": f"https://api.example.com/problems/{code}",
            "title": code.replace("_", " ").title(),
            "status": status,
            "code": code,
            "detail": detail,
        },
        media_type="application/problem+json",
    )


async def problem_handlers(request: Request, exc: Exception) -> JSONResponse:
    from fastapi import HTTPException

    if isinstance(exc, HTTPException):
        code = {
            401: "unauthorized",
            403: "forbidden",
            404: "not_found",
            503: "service_unavailable",
        }.get(exc.status_code, "internal")
        return problem(exc.status_code, code, str(exc.detail))
    return problem(500, "internal", "internal error")
