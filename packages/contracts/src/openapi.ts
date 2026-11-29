import { zodToJsonSchema } from "zod-to-json-schema";
import {
  DocumentCompleteRequestSchema,
  DocumentCompleteResponseSchema,
  DocumentDeleteResponseSchema,
  DocumentDetailSchema,
  DocumentInitRequestSchema,
  DocumentInitResponseSchema,
  DocumentListQuerySchema,
  DocumentListResponseSchema,
} from "./documents.js";
import {
  UsageSummaryQuerySchema,
  UsageSummaryResponseSchema,
} from "./metering.js";
import {
  HealthResponseSchema,
  ReadyResponseSchema,
  WarmupResponseSchema,
} from "./schemas.js";
import { SearchRequestSchema, SearchResponseSchema } from "./search.js";

/**
 * OpenAPI 3.1 document generated from the Zod schemas (agent.md §11:
 * "OpenAPI generated from schemas"; CI fails on drift via
 * `openapi:check`). Feature endpoints are added in the phase that ships
 * them: Phase 0 = edge contract, Phase 1 = documents + search + usage.
 */
export function buildOpenApiDocument(): Record<string, unknown> {
  const problemSchema = {
    type: "object",
    required: ["type", "title", "status", "code"],
    properties: {
      type: { type: "string" },
      title: { type: "string" },
      status: { type: "integer" },
      code: { type: "string" },
      detail: { type: "string" },
      instance: { type: "string" },
    },
  };

  const json = (schema: unknown) => ({
    "application/json": { schema: zodToJsonSchema(schema as never) },
  });
  const problem = {
    "application/problem+json": { schema: problemSchema },
  };

  // Shared parameters (§11: mutating POSTs accept Idempotency-Key).
  const idempotencyKey = {
    name: "Idempotency-Key",
    in: "header",
    required: false,
    description: "Client-generated key; a replay returns the original result (§11).",
    schema: { type: "string", minLength: 8, maxLength: 128 },
  };
  const documentId = {
    name: "documentId",
    in: "path",
    required: true,
    schema: { type: "string", format: "uuid" },
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Enterprise Agentic Hybrid RAG + GraphRAG Platform API",
      version: "0.1.0",
      description:
        "Public /v1 contract served by the Cloudflare gateway. See agent.md.",
    },
    paths: {
      "/healthz": {
        get: {
          operationId: "healthz",
          summary: "Liveness probe (no auth required)",
          responses: {
            "200": { description: "OK", content: json(HealthResponseSchema) },
          },
        },
      },
      "/readyz": {
        get: {
          operationId: "readyz",
          summary: "Readiness probe (no auth required)",
          responses: {
            "200": { description: "Ready", content: json(ReadyResponseSchema) },
            "503": { description: "Not ready", content: problem },
          },
        },
      },
      "/v1/warmup": {
        post: {
          operationId: "warmup",
          summary: "Best-effort warm-up when the UI opens (agent.md §15.4)",
          security: [{ bearerAuth: [] }],
          responses: {
            "200": { description: "Warmed", content: json(WarmupResponseSchema) },
            "401": { description: "Unauthorized", content: problem },
            "429": { description: "Rate limited", content: problem },
          },
        },
      },
      "/v1/documents": {
        post: {
          operationId: "initDocumentUpload",
          summary: "Initialize an upload and get a presigned R2 PUT (agent.md §4.5 A)",
          description:
            "No document bytes are sent to the API: the client uploads directly to R2 " +
            "with the returned presigned URL. Requires `documents:write`.",
          security: [{ bearerAuth: [] }],
          parameters: [idempotencyKey],
          requestBody: {
            required: true,
            content: json(DocumentInitRequestSchema),
          },
          responses: {
            "201": { description: "Upload initialized", content: json(DocumentInitResponseSchema) },
            "400": { description: "Validation failed", content: problem },
            "401": { description: "Unauthorized", content: problem },
            "403": { description: "Forbidden", content: problem },
            "409": { description: "Idempotency conflict", content: problem },
            "429": { description: "Rate limited or budget exceeded", content: problem },
          },
        },
        get: {
          operationId: "listDocuments",
          summary: "List documents visible to the caller (ACL-filtered)",
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: "cursor", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200 } },
            {
              name: "status",
              in: "query",
              schema: zodToJsonSchema(DocumentListQuerySchema.shape.status as never),
            },
            {
              name: "visibility",
              in: "query",
              schema: zodToJsonSchema(DocumentListQuerySchema.shape.visibility as never),
            },
          ],
          responses: {
            "200": { description: "Document page", content: json(DocumentListResponseSchema) },
            "401": { description: "Unauthorized", content: problem },
          },
        },
      },
      "/v1/documents/{documentId}/complete": {
        post: {
          operationId: "completeDocumentUpload",
          summary: "Verify the R2 upload and start the ingestion Workflow (§4.5 A.3)",
          security: [{ bearerAuth: [] }],
          parameters: [documentId, idempotencyKey],
          requestBody: { required: false, content: json(DocumentCompleteRequestSchema) },
          responses: {
            "200": { description: "Ingestion started", content: json(DocumentCompleteResponseSchema) },
            "400": { description: "Validation failed", content: problem },
            "404": { description: "Not found", content: problem },
            "409": { description: "Upload not finished or checksum mismatch", content: problem },
            "422": { description: "Not a text PDF (needs_ocr / corrupt_pdf)", content: problem },
          },
        },
      },
      "/v1/documents/{documentId}": {
        get: {
          operationId: "getDocument",
          summary: "Document detail plus ingestion status",
          security: [{ bearerAuth: [] }],
          parameters: [documentId],
          responses: {
            "200": { description: "Document", content: json(DocumentDetailSchema) },
            "404": { description: "Not found", content: problem },
          },
        },
        delete: {
          operationId: "deleteDocument",
          summary: "Soft delete (excluded from retrieval immediately) + bump corpus_version (§4.5 D)",
          security: [{ bearerAuth: [] }],
          parameters: [documentId, idempotencyKey],
          responses: {
            "200": { description: "Deleted", content: json(DocumentDeleteResponseSchema) },
            "403": { description: "Forbidden", content: problem },
            "404": { description: "Not found", content: problem },
          },
        },
      },
      "/v1/search": {
        post: {
          operationId: "search",
          summary: "Hybrid retrieval only — vector + BM25 [+ graph], RRF-fused (§8)",
          description:
            "No LLM is invoked. `degraded[]` lists channels dropped under timeout or " +
            "quota pressure; results are ACL-filtered at hydration (§8.6).",
          security: [{ bearerAuth: [] }],
          parameters: [idempotencyKey],
          requestBody: { required: true, content: json(SearchRequestSchema) },
          responses: {
            "200": { description: "Fused, ACL-filtered passages", content: json(SearchResponseSchema) },
            "400": { description: "Validation failed", content: problem },
            "429": { description: "Rate limited or budget exceeded", content: problem },
            "503": { description: "Degradation ladder exhausted", content: problem },
          },
        },
      },
      "/v1/usage": {
        get: {
          operationId: "getUsage",
          summary: "Tenant usage and cost, plus storage metrics (admin only, §14)",
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: "from",
              in: "query",
              schema: zodToJsonSchema(UsageSummaryQuerySchema.shape.from as never),
            },
            {
              name: "to",
              in: "query",
              schema: zodToJsonSchema(UsageSummaryQuerySchema.shape.to as never),
            },
            {
              name: "groupBy",
              in: "query",
              schema: zodToJsonSchema(UsageSummaryQuerySchema.shape.groupBy as never),
            },
          ],
          responses: {
            "200": { description: "Usage summary", content: json(UsageSummaryResponseSchema) },
            "403": { description: "Forbidden (admin role required)", content: problem },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      },
    },
  };
}
