import { r2KeyFor, type DocumentInitRequest, type DocumentInitResponse } from "@platform/contracts";
import type {
  DocumentStore,
  EmbeddingSpaceStore,
  EmbeddingProvider,
  ObjectStore,
  TenantScope,
} from "../../ports/index.js";

/**
 * Use case: initialize a document upload (agent.md §4.5 A.1-A.2).
 *
 * The API never receives document bytes: it records intent in Neon and hands
 * back a presigned R2 PUT scoped to exactly one tenant-namespaced key
 * (§6.3, §12.3 rule 6).
 */

export interface InitUploadDeps {
  documents: DocumentStore;
  embeddingSpaces: EmbeddingSpaceStore;
  objects: ObjectStore;
  embeddings: EmbeddingProvider;
  presignTtlSeconds: number;
  /** Upload cap from policies/ingestion.yaml (parse.maxBytes). */
  maxBytes: number;
}

export class UploadValidationError extends Error {
  constructor(
    readonly code: "too_large" | "unsupported_type",
    message: string,
  ) {
    super(message);
    this.name = "UploadValidationError";
  }
}

export async function initUpload(
  deps: InitUploadDeps,
  scope: TenantScope,
  input: DocumentInitRequest,
): Promise<DocumentInitResponse> {
  if (input.sizeBytes > deps.maxBytes) {
    throw new UploadValidationError("too_large", "file exceeds the configured upload cap");
  }
  if (input.mimeType !== "application/pdf") {
    throw new UploadValidationError("unsupported_type", "only text PDFs are supported in v1");
  }
  // `restricted` documents MUST carry an ACL, or nobody could ever read them
  // (§12.1: document ACL from day 1). Fail fast rather than create a black hole.
  if (input.visibility === "restricted" && input.acl.length === 0) {
    throw new UploadValidationError("unsupported_type", "restricted documents require an ACL");
  }

  // The embedding space is asserted at request time so ingest and query can
  // never diverge (§6.1: same space on both sides).
  const spaceId = await deps.embeddingSpaces.ensure({
    provider: deps.embeddings.space.provider,
    model: deps.embeddings.space.model,
    dims: deps.embeddings.space.dims,
    taskDoc: deps.embeddings.space.taskDoc,
    taskQuery: deps.embeddings.space.taskQuery,
    normalized: true,
  });

  // Ids are generated here (not by the DB) so the R2 key can embed the
  // document id and version in one shot (§6.3 layout).
  const documentId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  // `POST /v1/documents` always creates a NEW document (§11), so this is v1.
  const version = 1;
  const r2Key = r2KeyFor({ tenantId: scope.tenantId, documentId, version, artifact: "original.pdf" });

  const created = await deps.documents.createUpload({
    documentId,
    versionId,
    version,
    title: input.title,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    sha256: input.sha256,
    visibility: input.visibility,
    acl: input.acl,
    r2Key,
    embeddingSpaceId: spaceId,
  });

  const upload = await deps.objects.presignPut({
    key: r2Key,
    contentType: input.mimeType,
    sha256Hex: input.sha256,
    ttlSeconds: deps.presignTtlSeconds,
  });

  return {
    documentId: created.documentId,
    versionId: created.versionId,
    version: created.version,
    r2Key: created.r2Key,
    uploadUrl: upload.url,
    uploadMethod: upload.method,
    uploadHeaders: upload.headers,
    expiresAt: upload.expiresAt,
  };
}
