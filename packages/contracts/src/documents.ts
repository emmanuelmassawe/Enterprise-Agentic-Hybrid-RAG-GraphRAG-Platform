import { z } from "zod";
import { DOCUMENT_VISIBILITY, INGEST_ERROR_CODES } from "./enums.js";
import { IdempotencyKeySchema, PaginationQuerySchema, UuidSchema } from "./schemas.js";

/**
 * Document upload + ingestion contract (agent.md §4.5 flow A, §6.1, §11).
 *
 * Uploads go browser → R2 directly via a presigned PUT: the api Worker never
 * buffers document bytes (§17 anti-patterns) and never sees the content.
 */

/** Ingestion stage names (§7.2) — mirrors the DB CHECK constraint. */
export const INGEST_STAGES = [
  "fetch",
  "parse",
  "chunk",
  "scan",
  "embed",
  "index",
  "extract",
  "resolve",
  "graph",
  "finalize",
  "failed",
] as const;
export type IngestStage = (typeof INGEST_STAGES)[number];

export const INGEST_JOB_STATUSES = ["queued", "running", "searchable", "done", "failed"] as const;
export type IngestJobStatus = (typeof INGEST_JOB_STATUSES)[number];

export const DOCUMENT_STATUSES = [
  "pending_upload",
  "uploaded",
  "processing",
  "searchable",
  "ready",
  "failed",
  "deleted",
] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const AclPrincipalSchema = z.object({
  principalType: z.enum(["user", "role"]),
  principalId: z.string().min(1).max(128),
});
export type AclPrincipal = z.infer<typeof AclPrincipalSchema>;

/** POST /v1/documents — initialize an upload (no bytes in the request). */
export const DocumentInitRequestSchema = z.object({
  title: z.string().min(1).max(512),
  mimeType: z.literal("application/pdf"), // text PDFs only (§1.2)
  sizeBytes: z.number().int().positive().max(52_428_800), // policies/ingestion.yaml parse.maxBytes
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  visibility: z.enum(DOCUMENT_VISIBILITY).default("tenant"),
  acl: z.array(AclPrincipalSchema).max(200).default([]),
  idempotencyKey: IdempotencyKeySchema.optional(),
});
export type DocumentInitRequest = z.infer<typeof DocumentInitRequestSchema>;

export const DocumentInitResponseSchema = z.object({
  documentId: UuidSchema,
  versionId: UuidSchema,
  version: z.number().int().positive(),
  r2Key: z.string().min(1),
  uploadUrl: z.string().url(),
  uploadMethod: z.literal("PUT"),
  /** Headers the client MUST send with the presigned PUT (content-type, sha256). */
  uploadHeaders: z.record(z.string(), z.string()),
  expiresAt: z.string().datetime({ offset: true }),
});
export type DocumentInitResponse = z.infer<typeof DocumentInitResponseSchema>;

/** POST /v1/documents/{id}/complete — verify the upload, start ingestion. */
export const DocumentCompleteRequestSchema = z.object({
  idempotencyKey: IdempotencyKeySchema.optional(),
});
export type DocumentCompleteRequest = z.infer<typeof DocumentCompleteRequestSchema>;

export const IngestionStatusSchema = z.object({
  jobId: UuidSchema.optional(),
  stage: z.enum(INGEST_STAGES).optional(),
  status: z.enum(INGEST_JOB_STATUSES).optional(),
  attempts: z.number().int().nonnegative().default(0),
  errorCode: z.enum(INGEST_ERROR_CODES).optional(),
  errorDetail: z.string().max(512).optional(),
  startedAt: z.string().datetime({ offset: true }).optional(),
  finishedAt: z.string().datetime({ offset: true }).optional(),
  stats: z.record(z.string(), z.unknown()).default({}),
  /**
   * §7.2 `graph_pending`: the document is searchable (vector + BM25) but its
   * Neo4j projection is missing, so it contributes nothing to the graph channel
   * (ADR-0017). Absent or false once stage 9 has written the projection.
   */
  graphPending: z.boolean().optional(),
  /** Typed code (§7.4) of the last failed projection build; `graph_unavailable`
   *  means Neo4j was down, `llm_invalid_output` means extraction was unusable.
   *  The column is unconstrained `text`, so this is widened at the boundary the
   *  same way `errorCode` is. */
  graphErrorCode: z.enum(INGEST_ERROR_CODES).optional(),
});
export type IngestionStatus = z.infer<typeof IngestionStatusSchema>;

export const DocumentCompleteResponseSchema = z.object({
  documentId: UuidSchema,
  versionId: UuidSchema,
  status: z.enum(DOCUMENT_STATUSES),
  workflowInstanceId: z.string().min(1).optional(),
  ingestion: IngestionStatusSchema,
});
export type DocumentCompleteResponse = z.infer<typeof DocumentCompleteResponseSchema>;

export const DocumentSummarySchema = z.object({
  id: UuidSchema,
  title: z.string(),
  mimeType: z.string(),
  visibility: z.enum(DOCUMENT_VISIBILITY),
  status: z.enum(DOCUMENT_STATUSES),
  currentVersion: z.number().int().nonnegative().nullable(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().nullable(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
});
export type DocumentSummary = z.infer<typeof DocumentSummarySchema>;

export const DocumentDetailSchema = DocumentSummarySchema.extend({
  pageCurrent: z.number().int().nullable().optional(),
  ingestion: IngestionStatusSchema,
});
export type DocumentDetail = z.infer<typeof DocumentDetailSchema>;

export const DocumentListQuerySchema = PaginationQuerySchema.extend({
  status: z.enum(DOCUMENT_STATUSES).optional(),
  visibility: z.enum(DOCUMENT_VISIBILITY).optional(),
});
export type DocumentListQuery = z.infer<typeof DocumentListQuerySchema>;

export const DocumentListResponseSchema = z.object({
  items: z.array(DocumentSummarySchema),
  nextCursor: z.string().nullable(),
});
export type DocumentListResponse = z.infer<typeof DocumentListResponseSchema>;

export const DocumentDeleteResponseSchema = z.object({
  documentId: UuidSchema,
  status: z.literal("deleted"),
  /** Bumped so retrieval caches invalidate immediately (§4.5 flow D, §8.5). */
  corpusVersion: z.number().int().nonnegative(),
  purge: z.enum(["queued", "not_scheduled"]).default("not_scheduled"),
});
export type DocumentDeleteResponse = z.infer<typeof DocumentDeleteResponseSchema>;

/** R2 object layout (§6.3): tenants/{tenant}/documents/{doc}/v{n}/… */
export function r2KeyFor(params: {
  tenantId: string;
  documentId: string;
  version: number;
  artifact: "original.pdf" | "parsed.md" | "extraction.jsonl";
}): string {
  return `tenants/${params.tenantId}/documents/${params.documentId}/v${params.version}/${params.artifact}`;
}
