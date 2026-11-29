import type { ErrorCode } from "./enums.js";

/**
 * RFC 9457 `application/problem+json` (agent.md §11). Every API error —
 * gateway and api — uses this shape with a stable `code`. Never leak
 * internals (stack traces, SQL, provider messages) in `detail`.
 */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  code: ErrorCode;
  detail?: string;
  instance?: string;
  /** Machine-readable extras (e.g. retry_after_s, approval_id). */
  [key: string]: unknown;
}

const TITLES: Record<ErrorCode, string> = {
  validation_failed: "Validation failed",
  unauthorized: "Unauthorized",
  forbidden: "Forbidden",
  not_found: "Not found",
  rate_limited: "Rate limited",
  budget_exceeded: "Budget exceeded",
  guardrail_blocked: "Blocked by guardrail",
  approval_required: "Approval required",
  conflict: "Conflict",
  degraded: "Degraded service",
  service_unavailable: "Service unavailable",
  internal: "Internal error",
};

const STATUSES: Record<ErrorCode, number> = {
  validation_failed: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  rate_limited: 429,
  budget_exceeded: 429,
  guardrail_blocked: 403,
  approval_required: 409,
  conflict: 409,
  degraded: 503,
  service_unavailable: 503,
  internal: 500,
};

export function problem(
  code: ErrorCode,
  detail?: string,
  extras: Record<string, unknown> = {},
): ProblemDetails {
  return {
    type: `https://api.example.com/problems/${code}`,
    title: TITLES[code],
    status: STATUSES[code],
    code,
    ...(detail ? { detail } : {}),
    ...extras,
  };
}

export function problemResponse(
  code: ErrorCode,
  detail?: string,
  extras: Record<string, unknown> = {},
): Response {
  const body = problem(code, detail, extras);
  return new Response(JSON.stringify(body), {
    status: body.status,
    headers: { "content-type": "application/problem+json" },
  });
}
