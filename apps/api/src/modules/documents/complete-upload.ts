import type { DocumentCompleteResponse } from "@platform/contracts";
import type {
  DocumentStore,
  IngestionJobStore,
  ObjectStore,
  TenantScope,
  WorkflowStarter,
} from "../../ports/index.js";
import { hasPdfMagic } from "../../adapters/r2.js";

/**
 * Use case: finalize an upload and start ingestion (agent.md §4.5 A.3-A.4).
 *
 * The Worker HEADs R2 and reads only the first bytes for the `%PDF-` magic
 * check — it never downloads or buffers the object (§17 anti-patterns). The
 * full sha256 verification happens in `ingest-worker` stage 1 (§7.2), which
 * downloads the file anyway.
 */

export interface CompleteUploadDeps {
  documents: DocumentStore;
  jobs: IngestionJobStore;
  objects: ObjectStore;
  workflows: WorkflowStarter;
  maxBytes: number;
  maxAttempts: number;
  requirePdfMagic: boolean;
}

export class CompleteUploadError extends Error {
  constructor(
    readonly status: number,
    readonly code: "not_found" | "conflict" | "validation_failed",
    message: string,
  ) {
    super(message);
    this.name = "CompleteUploadError";
  }
}

export async function completeUpload(
  deps: CompleteUploadDeps,
  scope: TenantScope,
  documentId: string,
): Promise<DocumentCompleteResponse> {
  const found = await deps.documents.get(documentId);
  if (!found) throw new CompleteUploadError(404, "not_found", "document not found");

  const { document, version } = found;
  if (!version) throw new CompleteUploadError(409, "conflict", "document has no version");
  if (document.status === "deleted") {
    throw new CompleteUploadError(404, "not_found", "document not found");
  }

  // Already finalized: idempotent replay returns the same answer (§17 rule 3).
  const existingJob = await deps.jobs.getLatestForVersion(version.id);
  if (existingJob && document.status !== "pending_upload") {
    return {
      documentId: document.id,
      versionId: version.id,
      status: document.status,
      ingestion: {
        jobId: existingJob.id,
        stage: existingJob.stage,
        status: existingJob.status,
        attempts: existingJob.attempts,
        errorCode: (existingJob.errorCode as never) ?? undefined,
        errorDetail: existingJob.errorDetail ?? undefined,
        startedAt: existingJob.startedAt?.toISOString(),
        finishedAt: existingJob.finishedAt?.toISOString(),
        stats: existingJob.stats,
      },
    };
  }

  const head = await deps.objects.head(version.r2Key);
  if (!head.exists) {
    throw new CompleteUploadError(409, "conflict", "upload not finished");
  }
  if (head.sizeBytes === 0) {
    throw new CompleteUploadError(409, "conflict", "uploaded object is empty");
  }
  if (head.sizeBytes > deps.maxBytes) {
    throw new CompleteUploadError(413, "validation_failed", "object exceeds the size cap");
  }
  if (head.contentType && !head.contentType.startsWith("application/pdf")) {
    throw new CompleteUploadError(415, "validation_failed", "object is not a PDF");
  }

  if (deps.requirePdfMagic) {
    const bytes = await deps.objects.peek(version.r2Key, 5);
    if (!bytes || !hasPdfMagic(bytes)) {
      throw new CompleteUploadError(422, "validation_failed", "object is not a text PDF");
    }
  }

  await deps.documents.markUploaded({
    documentId: document.id,
    versionId: version.id,
    sizeBytes: head.sizeBytes,
    sha256: version.sha256,
  });

  const job = await deps.jobs.create({ versionId: version.id, kind: "ingest" });
  // Deterministic instance id makes a replayed request a no-op (§4.5 A.4).
  const started = await deps.workflows.startIngestion({
    tenantId: scope.tenantId,
    documentId: document.id,
    versionId: version.id,
    requestId: scope.requestId,
    maxAttempts: deps.maxAttempts,
  });

  return {
    documentId: document.id,
    versionId: version.id,
    status: "uploaded",
    workflowInstanceId: started.instanceId,
    ingestion: {
      jobId: job.id,
      stage: job.stage,
      status: job.status,
      attempts: job.attempts,
      stats: job.stats,
    },
  };
}
