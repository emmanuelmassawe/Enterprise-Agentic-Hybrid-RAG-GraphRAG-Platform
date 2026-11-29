import { sql, type Kysely, type Transaction } from "kysely";
import { UuidSchema } from "@platform/contracts";
import type { Database } from "./schema.js";

/**
 * Tenant-scoped transactions (agent.md §12.3 rule 1).
 *
 * Every store call runs inside `withTenant`, which pins Postgres RLS for the
 * transaction with `set_config('app.tenant_id', $1, true)` (LOCAL: it dies
 * with the transaction, so a pooled connection can never leak a tenant).
 *
 * Queries *also* filter on `tenant_id` explicitly — RLS is the backstop, the
 * explicit filter is what the planner uses and what code review can see.
 */

export type TenantDb = Transaction<Database>;

export class TenantScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantScopeError";
  }
}

/** Fail fast on a malformed tenant id before it reaches the database. */
export function assertTenantId(tenantId: string): string {
  const parsed = UuidSchema.safeParse(tenantId);
  if (!parsed.success) throw new TenantScopeError("invalid tenant id");
  return parsed.data;
}

export async function withTenant<T>(
  db: Kysely<Database>,
  tenantId: string,
  fn: (tx: TenantDb) => Promise<T>,
): Promise<T> {
  const id = assertTenantId(tenantId);
  return db.transaction().execute(async (tx) => {
    await tx.executeQuery(sql`select set_config('app.tenant_id', ${id}, true)`.compile(tx));
    return fn(tx);
  });
}

/** Read-only variant: same RLS pinning, `READ ONLY` for planner safety. */
export async function withTenantReadOnly<T>(
  db: Kysely<Database>,
  tenantId: string,
  fn: (tx: TenantDb) => Promise<T>,
): Promise<T> {
  const id = assertTenantId(tenantId);
  return db.transaction().execute(async (tx) => {
    await tx.executeQuery(sql`set transaction read only`.compile(tx));
    await tx.executeQuery(sql`select set_config('app.tenant_id', ${id}, true)`.compile(tx));
    return fn(tx);
  });
}
