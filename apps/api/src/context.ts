import type { Hono } from "hono";
import type { Role } from "@platform/contracts";
import type { TenantScope } from "./ports/index.js";

/**
 * Request context for the api Worker (agent.md §5.1).
 *
 * `tenantContext` is produced ONLY by the middleware that verifies the
 * gateway marker and the gateway-set trusted headers — never from the client.
 */

export interface ApiTenantContext {
  tenantId: string;
  userId: string;
  role: string;
  plan: string;
  requestId: string;
}

export type ApiVariables = { tenantContext: ApiTenantContext };
export type ApiApp = Hono<{ Variables: ApiVariables }>;

/** Roles the caller holds: the provider role, plus `member` baseline (§12.1). */
export function rolesFor(role: string): readonly Role[] {
  const known: readonly Role[] = ["owner", "admin", "member", "viewer", "reviewer"];
  return known.includes(role as Role) ? [role as Role] : [];
}

export function scopeFromContext(ctx: ApiTenantContext): TenantScope {
  return {
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    role: ctx.role,
    roles: rolesFor(ctx.role),
    plan: ctx.plan,
    requestId: ctx.requestId,
  };
}
