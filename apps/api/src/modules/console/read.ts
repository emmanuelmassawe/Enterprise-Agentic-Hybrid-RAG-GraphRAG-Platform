import {
  ConsoleListResponseSchema,
  type ConsoleView,
  type ConsoleQuery,
} from "@platform/contracts";
import {
  ConsoleReadError,
  type ConsoleStoreFactory,
} from "../../ports/console.js";
import type { TenantScope } from "../../ports/index.js";
/** A decision permission is NOT an execution permission. This surface is GET only. */
export async function readConsole(
  store: ConsoleStoreFactory,
  scope: TenantScope,
  view: ConsoleView,
  query: ConsoleQuery,
) {
  const allowed =
    scope.role === "owner" ||
    scope.role === "admin" ||
    (view === "review-queue" && scope.role === "reviewer");
  if (!allowed) throw new ConsoleReadError("forbidden");
  return ConsoleListResponseSchema.parse(
    await store.forTenant(scope).list(view, query),
  );
}
