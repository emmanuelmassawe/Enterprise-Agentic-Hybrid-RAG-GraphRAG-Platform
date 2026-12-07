import { Hono } from "hono";
import {
  DocumentCompleteRequestSchema,
  DocumentInitRequestSchema,
  DocumentListQuerySchema,
  problemResponse,
} from "@platform/contracts";
import type { ApiApp, ApiVariables } from "../context.js";
import { scopeFromContext } from "../context.js";
import { hasPermission } from "../auth/permissions.js";
import type { ApiDeps } from "../deps.js";
import { UploadIdentityError, EmbeddingSpaceNotProvisionedError } from "../ports/index.js";
import { withIdempotency } from "../modules/idempotency.js";
import { initUpload, UploadValidationError } from "../modules/documents/init-upload.js";
import { completeUpload, CompleteUploadError } from "../modules/documents/complete-upload.js";
import { getDocument, listDocuments } from "../modules/documents/queries.js";
import { deleteDocument, DocumentDeleteError } from "../modules/documents/delete.js";

/**
 * `/v1/documents` routes (agent.md §11, §4.5 flow A).
 *
 * Every handler: verify permission → validate with Zod → run the use case with
 * the verified tenant scope → map typed errors to RFC 9457 problems.
 */
export function documentsRouter(deps: ApiDeps): ApiApp {
  const app = new Hono<{ Variables: ApiVariables }>();

  app.post("/", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    if (!hasPermission(scope.role, "documents:write")) {
      return problemResponse("forbidden", "documents:write required");
    }

    const parsed = DocumentInitRequestSchema.safeParse({
      ...(await c.req.json().catch(() => ({}))),
      idempotencyKey: c.req.header("idempotency-key"),
    });
    if (!parsed.success) {
      return problemResponse("validation_failed", "invalid document upload request");
    }
    const input = parsed.data;

    const meter = deps.createMeter(scope);
    try {
      const outcome = await withIdempotency(
        deps.cache,
        { tenantId: scope.tenantId, route: "POST /v1/documents", key: input.idempotencyKey },
        async () => ({
          status: 201,
          body: await initUpload(
            {
              documents: deps.backend.documents.forTenant(scope),
              embeddingSpaces: deps.backend.embeddingSpaces,
              objects: deps.objects,
              embeddings: deps.embeddings,
              presignTtlSeconds: deps.presignTtlSeconds,
              maxBytes: deps.policies.ingestion.parse.maxBytes,
            },
            scope,
            input,
          ),
        }),
      );
      await meter.flush();
      return c.json(outcome.body, outcome.status as 201);
    } catch (error) {
      await meter.flush();
      if (error instanceof UploadIdentityError) {
        return problemResponse("forbidden", "upload user is not provisioned for this tenant");
      }
      if (error instanceof EmbeddingSpaceNotProvisionedError) {
        return problemResponse("service_unavailable", "embedding space is not provisioned");
      }
      if (error instanceof UploadValidationError) {
        return problemResponse(
          error.code === "too_large" ? "validation_failed" : "validation_failed",
          error.message,
        );
      }
      deps.logger.error("document init failed", { requestId: scope.requestId });
      return problemResponse("internal", "could not initialize upload");
    }
  });

  app.post("/:documentId/complete", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    if (!hasPermission(scope.role, "documents:write")) {
      return problemResponse("forbidden", "documents:write required");
    }
    const documentId = c.req.param("documentId");

    const body = await c.req.json().catch(() => ({}));
    const parsed = DocumentCompleteRequestSchema.safeParse({
      ...body,
      idempotencyKey: c.req.header("idempotency-key"),
    });
    if (!parsed.success) return problemResponse("validation_failed", "invalid request");

    const meter = deps.createMeter(scope);
    try {
      const outcome = await withIdempotency(
        deps.cache,
        { tenantId: scope.tenantId, route: `POST /v1/documents/${documentId}/complete`, key: parsed.data.idempotencyKey },
        async () => ({
          status: 200,
          body: await completeUpload(
            {
              documents: deps.backend.documents.forTenant(scope),
              jobs: deps.backend.jobs.forTenant(scope),
              objects: deps.objects,
              workflows: deps.workflows,
              maxBytes: deps.policies.ingestion.parse.maxBytes,
              maxAttempts: deps.policies.ingestion.retry.maxAttempts,
              requirePdfMagic: deps.policies.ingestion.parse.requirePdfMagic,
            },
            scope,
            documentId,
          ),
        }),
      );
      // The workflow instance id is not part of the idempotent body contract;
      // metering a queue op keeps §4.6's "meter queue operations" rule true.
      meter.record({
        kind: "queue",
        provider: "cloudflare",
        model: "ingest-jobs",
        units: 1,
        subjectId: outcome.body.versionId,
        meta: { queue: "ingest-jobs", replayed: outcome.replayed },
      });
      await meter.flush();
      return c.json(outcome.body, 200);
    } catch (error) {
      await meter.flush();
      if (error instanceof CompleteUploadError) {
        const code =
          error.code === "not_found"
            ? "not_found"
            : error.code === "conflict"
              ? "conflict"
              : "validation_failed";
        return problemResponse(code, error.message);
      }
      deps.logger.error("document complete failed", { requestId: scope.requestId });
      return problemResponse("internal", "could not complete upload");
    }
  });

  app.get("/", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    if (!hasPermission(scope.role, "documents:read")) {
      return problemResponse("forbidden", "documents:read required");
    }
    const parsed = DocumentListQuerySchema.safeParse({
      cursor: c.req.query("cursor"),
      limit: c.req.query("limit") ?? 50,
      status: c.req.query("status"),
      visibility: c.req.query("visibility"),
    });
    if (!parsed.success) return problemResponse("validation_failed", "invalid query");

    const result = await listDocuments(
      { documents: deps.backend.documents.forTenant(scope) },
      scope,
      parsed.data,
    );
    return c.json(result);
  });

  app.get("/:documentId", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    if (!hasPermission(scope.role, "documents:read")) {
      return problemResponse("forbidden", "documents:read required");
    }
    const detail = await getDocument(
      {
        documents: deps.backend.documents.forTenant(scope),
        jobs: deps.backend.jobs.forTenant(scope),
      },
      scope,
      c.req.param("documentId"),
    );
    if (!detail) return problemResponse("not_found", "document not found");
    return c.json(detail);
  });

  app.delete("/:documentId", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    const meter = deps.createMeter(scope);
    try {
      const result = await deleteDocument(
        { documents: deps.backend.documents.forTenant(scope) },
        scope,
        c.req.param("documentId"),
      );
      await meter.flush();
      return c.json(result);
    } catch (error) {
      await meter.flush();
      if (error instanceof DocumentDeleteError) {
        return problemResponse(error.code, error.message);
      }
      deps.logger.error("document delete failed", { requestId: scope.requestId });
      return problemResponse("internal", "could not delete document");
    }
  });

  return app;
}
