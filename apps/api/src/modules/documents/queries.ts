import type {
  DocumentDetail,
  DocumentListQuery,
  DocumentListResponse,
  DocumentSummary,
} from "@platform/contracts";
import { principalKeys } from "@platform/core";
import type {
  DocumentStore,
  IngestionJobStore,
  TenantScope,
} from "../../ports/index.js";
import type { DocumentRow, DocumentVersionRow } from "../../ports/types.js";

/**
 * Use cases: list + detail (agent.md §11). Both are ACL-filtered in SQL
 * (§8.6) — a caller can never enumerate documents they may not read.
 */

function toSummary(row: DocumentRow, version: DocumentVersionRow | null): DocumentSummary {
  return {
    id: row.id,
    title: row.title,
    mimeType: row.mimeType,
    visibility: row.visibility,
    status: row.status,
    currentVersion: version?.version ?? null,
    sizeBytes: version ? Number(version.sizeBytes) : 0,
    sha256: version?.sha256 ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listDocuments(
  deps: { documents: DocumentStore },
  scope: TenantScope,
  query: DocumentListQuery,
): Promise<DocumentListResponse> {
  const { items, nextCursor } = await deps.documents.list({
    cursor: query.cursor,
    limit: query.limit,
    status: query.status,
    visibility: query.visibility,
    principalKeys: principalKeys({ userId: scope.userId, roles: scope.roles }),
  });
  return {
    items: items.map((row) => toSummary(row, null)),
    nextCursor,
  };
}

export async function getDocument(
  deps: { documents: DocumentStore; jobs: IngestionJobStore },
  scope: TenantScope,
  documentId: string,
): Promise<DocumentDetail | null> {
  const found = await deps.documents.get(documentId);
  if (!found) return null;
  const { document, version } = found;
  const job = version ? await deps.jobs.getLatestForVersion(version.id) : null;
  return {
    ...toSummary(document, version),
    ingestion: {
      jobId: job?.id,
      stage: job?.stage,
      status: job?.status,
      attempts: job?.attempts ?? 0,
      errorCode: (job?.errorCode as never) ?? undefined,
      errorDetail: job?.errorDetail ?? undefined,
      startedAt: job?.startedAt?.toISOString(),
      finishedAt: job?.finishedAt?.toISOString(),
      stats: job?.stats ?? {},
      // From the VERSION row, not the job row: the flag lives on the version
      // (§7.2, migration 0003) and survives the job, which is what makes
      // "why is this document missing from the graph?" answerable long after
      // ingestion finished (ADR-0017).
      graphPending: version?.graphPending || undefined,
      graphErrorCode: (version?.graphErrorCode as never) ?? undefined,
    },
  };
}
