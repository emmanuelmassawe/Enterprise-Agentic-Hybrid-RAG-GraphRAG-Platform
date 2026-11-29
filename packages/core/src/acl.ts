/**
 * Document ACL decisions (agent.md §6.1, §8.6, §12.1).
 *
 * Pure predicate; the SQL enforcement point lives in the Neon adapter
 * (§8.6: hydration is the *single* authorization enforcement point). This
 * module exists so the same rule is testable without a database and can be
 * reused by the console UI and by eval harnesses.
 */

import { DOCUMENT_VISIBILITY, type DocumentVisibility } from "@platform/contracts";

export interface AclPrincipal {
  userId: string;
  roles: readonly string[];
}

export interface AclEntry {
  principalType: "user" | "role";
  principalId: string;
}

export interface DocumentAcl {
  visibility: DocumentVisibility;
  entries: readonly AclEntry[];
}

/** Principal keys used by the SQL `= ANY($n)` filter (adapter-facing). */
export function principalKeys(principal: AclPrincipal): string[] {
  return [`user:${principal.userId}`, ...principal.roles.map((r) => `role:${r}`)];
}

/**
 * `tenant` visibility: any member of the tenant may read (§6.1).
 * `restricted`: only principals listed in `document_acl`.
 * Unknown visibility fails closed.
 */
export function canReadDocument(acl: DocumentAcl, principal: AclPrincipal): boolean {
  if (!DOCUMENT_VISIBILITY.includes(acl.visibility)) return false;
  if (acl.visibility === "tenant") return true;
  const keys = new Set(principalKeys(principal));
  return acl.entries.some((e) => keys.has(`${e.principalType}:${e.principalId}`));
}

/** Filter a candidate list, preserving order (used before returning passages). */
export function filterReadable<T>(
  items: readonly T[],
  aclOf: (item: T) => DocumentAcl,
  principal: AclPrincipal,
): T[] {
  return items.filter((item) => canReadDocument(aclOf(item), principal));
}
