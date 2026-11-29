import type { DocumentDeleteResponse } from "@platform/contracts";
import type { DocumentStore, TenantScope } from "../../ports/index.js";

/**
 * Use case: soft delete (agent.md §4.5 flow D).
 *
 * Semantics: the document is excluded from retrieval immediately (chunks
 * deactivated, `deleted_at` set) and `tenants.corpus_version` is bumped so
 * every retrieval-id cache entry for the tenant goes stale at once (§8.5).
 * The audit entry is written **in the same transaction** — security-critical
 * writes never go through a queue (§4.6).
 *
 * The async purge of R2/Neo4j rows is a Phase 4 workflow (§21 P4); Phase 1
 * reports `purge: "not_scheduled"` so callers never assume data is gone.
 */

export interface DeleteDocumentDeps {
  documents: DocumentStore;
}

export class DocumentDeleteError extends Error {
  constructor(
    readonly status: number,
    readonly code: "not_found" | "forbidden",
    message: string,
  ) {
    super(message);
    this.name = "DocumentDeleteError";
  }
}

const DELETE_PERMISSION_ROLES = new Set(["owner", "admin"]);

export async function deleteDocument(
  deps: DeleteDocumentDeps,
  scope: TenantScope,
  documentId: string,
): Promise<DocumentDeleteResponse> {
  const found = await deps.documents.get(documentId);
  if (!found || found.document.status === "deleted") {
    throw new DocumentDeleteError(404, "not_found", "document not found");
  }
  // `documents:delete` (§12.1). An agent-initiated delete is T3 and arrives
  // here only after approval (Phase 4); the role check still applies.
  if (!DELETE_PERMISSION_ROLES.has(scope.role)) {
    throw new DocumentDeleteError(403, "forbidden", "documents:delete requires owner or admin");
  }

  const { corpusVersion } = await deps.documents.softDelete(documentId, {
    action: "document.soft_delete",
    targetType: "document",
    targetId: documentId,
    actor: scope.userId,
    meta: { requestId: scope.requestId, previousStatus: found.document.status },
  });

  return { documentId, status: "deleted", corpusVersion, purge: "not_scheduled" };
}
