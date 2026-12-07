import { sql, type Kysely } from "kysely";
import { z } from "zod";
import {
  ConsoleListResponseSchema,
  type ConsoleView,
  type ConsoleQuery,
  type ConsoleListResponse,
} from "@platform/contracts";
import {
  ConsoleReadError,
  type ConsoleStoreFactory,
} from "../../../ports/console.js";
import { withTenantReadOnly } from "../tenant.js";
import { resolveTenantUser } from "../identity.js";
import type { Database } from "../schema.js";
const Cursor = z
  .object({ at: z.string().datetime({ offset: true }), id: z.string().uuid() })
  .strict();
function cursor(raw?: string): z.infer<typeof Cursor> | null {
  if (!raw) return null;
  try {
    return Cursor.parse(JSON.parse(atob(raw)));
  } catch {
    throw new ConsoleReadError("validation_failed");
  }
}
/** Query fragments are a closed catalog, never client supplied identifiers. */
const projections = {
  approvals: sql`select id, kind, status, tier, expires_at, created_at, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at from approvals`,
  "review-queue": sql`select id, reason as kind, status, created_at, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at from review_queue`,
  audit: sql`select id, action as kind, 'recorded'::text as status, at as created_at, to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at from audit_log`,
};
export function createNeonConsoleFactory(
  db: Kysely<Database>,
): ConsoleStoreFactory {
  return {
    forTenant(scope) {
      return {
        async list(
          view: ConsoleView,
          query: ConsoleQuery,
        ): Promise<ConsoleListResponse> {
          const after = cursor(query.cursor);
          return withTenantReadOnly(db, scope.tenantId, async (tx) => {
            if (!(await resolveTenantUser(tx, scope.tenantId, scope.userId)))
              throw new ConsoleReadError("forbidden");
            const time = view === "audit" ? sql`at` : sql`created_at`;
            const result = await sql<Record<string, unknown>>`
          ${projections[view]} where tenant_id = ${scope.tenantId}
            and (${after?.at ?? null}::timestamptz is null or (${time}, id) < (${after?.at ?? null}::timestamptz, ${after?.id ?? null}::uuid))
          order by ${time} desc, id desc limit ${query.limit + 1}
        `.execute(tx);
            const page = result.rows.slice(0, query.limit);
            const iso = (value: unknown) =>
              value instanceof Date
                ? value.toISOString()
                : new Date(String(value)).toISOString();
            const items = page.map((r) => ({
              id: r.id,
              kind: r.kind,
              status: r.status,
              createdAt: iso(r.created_at),
              ...(view === "approvals"
                ? {
                    tier: r.tier,
                    expiresAt: r.expires_at == null ? null : iso(r.expires_at),
                  }
                : {}),
            }));
            const last = page.at(-1);
            return ConsoleListResponseSchema.parse({
              items,
              nextCursor:
                result.rows.length > query.limit && last
                  ? btoa(JSON.stringify({ at: last.cursor_at, id: last.id }))
                  : null,
            });
          });
        },
      };
    },
  };
}
