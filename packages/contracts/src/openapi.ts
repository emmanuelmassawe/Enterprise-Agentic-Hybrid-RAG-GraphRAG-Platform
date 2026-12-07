import { ConsoleListResponseSchema } from "./console.js";
import { ReadOnlyToolCallSchema, AgentToolEventSchema } from "./tools.js";
import {
  AgentRunSchema,
  AgentAnswerSchema,
  AgentStreamEventSchema,
  ConversationCreateRequestSchema,
  ConversationSchema,
  ConversationHistorySchema,
  MessageCreateRequestSchema,
} from "./agent.js";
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
      run_id: { type: "string", format: "uuid" },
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
    description:
      "Client-generated key; a replay returns the original result (§11).",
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
      ...Object.fromEntries(
        ["approvals", "review-queue", "audit"].map((view) => [
          `/v1/${view}`,
          {
            get: {
              summary:
                "Read-only tenant console metadata; no decision/execution capability",
              security: [{ bearerAuth: [] }],
              parameters: [
                {
                  name: "limit",
                  in: "query",
                  schema: {
                    type: "integer",
                    minimum: 1,
                    maximum: 50,
                    default: 20,
                  },
                },
                {
                  name: "cursor",
                  in: "query",
                  schema: { type: "string", maxLength: 512 },
                },
              ],
              responses: {
                "200": {
                  description: "Metadata page (no payload/content/audit meta)",
                  content: json(ConsoleListResponseSchema),
                },
                "400": {
                  description: "Invalid query or cursor",
                  content: problem,
                },
                "401": {
                  description: "Authentication required",
                  content: problem,
                },
                "403": {
                  description: "Role or tenant user mapping denied",
                  content: problem,
                },
                "503": { description: "Read unavailable", content: problem },
              },
            },
          },
        ]),
      ),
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
            "200": {
              description: "Warmed",
              content: json(WarmupResponseSchema),
            },
            "401": { description: "Unauthorized", content: problem },
            "429": { description: "Rate limited", content: problem },
          },
        },
      },
      "/v1/documents": {
        post: {
          operationId: "initDocumentUpload",
          summary:
            "Initialize an upload and get a presigned R2 PUT (agent.md §4.5 A)",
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
            "201": {
              description: "Upload initialized",
              content: json(DocumentInitResponseSchema),
            },
            "400": { description: "Validation failed", content: problem },
            "401": { description: "Unauthorized", content: problem },
            "403": { description: "Forbidden", content: problem },
            "409": { description: "Idempotency conflict", content: problem },
            "429": {
              description: "Rate limited or budget exceeded",
              content: problem,
            },
          },
        },
        get: {
          operationId: "listDocuments",
          summary: "List documents visible to the caller (ACL-filtered)",
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: "cursor", in: "query", schema: { type: "string" } },
            {
              name: "limit",
              in: "query",
              schema: { type: "integer", minimum: 1, maximum: 200 },
            },
            {
              name: "status",
              in: "query",
              schema: zodToJsonSchema(
                DocumentListQuerySchema.shape.status as never,
              ),
            },
            {
              name: "visibility",
              in: "query",
              schema: zodToJsonSchema(
                DocumentListQuerySchema.shape.visibility as never,
              ),
            },
          ],
          responses: {
            "200": {
              description: "Document page",
              content: json(DocumentListResponseSchema),
            },
            "401": { description: "Unauthorized", content: problem },
          },
        },
      },
      "/v1/documents/{documentId}/complete": {
        post: {
          operationId: "completeDocumentUpload",
          summary:
            "Verify the R2 upload and start the ingestion Workflow (§4.5 A.3)",
          security: [{ bearerAuth: [] }],
          parameters: [documentId, idempotencyKey],
          requestBody: {
            required: false,
            content: json(DocumentCompleteRequestSchema),
          },
          responses: {
            "200": {
              description: "Ingestion started",
              content: json(DocumentCompleteResponseSchema),
            },
            "400": { description: "Validation failed", content: problem },
            "404": { description: "Not found", content: problem },
            "409": {
              description: "Upload not finished or checksum mismatch",
              content: problem,
            },
            "422": {
              description: "Not a text PDF (needs_ocr / corrupt_pdf)",
              content: problem,
            },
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
            "200": {
              description: "Document",
              content: json(DocumentDetailSchema),
            },
            "404": { description: "Not found", content: problem },
          },
        },
        delete: {
          operationId: "deleteDocument",
          summary:
            "Soft delete (excluded from retrieval immediately) + bump corpus_version (§4.5 D)",
          security: [{ bearerAuth: [] }],
          parameters: [documentId, idempotencyKey],
          responses: {
            "200": {
              description: "Deleted",
              content: json(DocumentDeleteResponseSchema),
            },
            "403": { description: "Forbidden", content: problem },
            "404": { description: "Not found", content: problem },
          },
        },
      },
      "/v1/search": {
        post: {
          operationId: "search",
          summary:
            "Hybrid retrieval only — vector + BM25 [+ graph], RRF-fused (§8)",
          description:
            "No LLM is invoked. `degraded[]` lists channels dropped under timeout or " +
            "quota pressure; results are ACL-filtered at hydration (§8.6).",
          security: [{ bearerAuth: [] }],
          parameters: [idempotencyKey],
          requestBody: { required: true, content: json(SearchRequestSchema) },
          responses: {
            "200": {
              description: "Fused, ACL-filtered passages",
              content: json(SearchResponseSchema),
            },
            "400": { description: "Validation failed", content: problem },
            "429": {
              description: "Rate limited or budget exceeded",
              content: problem,
            },
            "503": {
              description: "Degradation ladder exhausted",
              content: problem,
            },
          },
        },
      },
      "/v1/conversations": {
        post: {
          operationId: "createConversation",
          summary: "Create an actor-owned conversation",
          description:
            "Requires documents:read. Identity is derived from verified authentication, never the request body. A repeated key with a changed title is a conflict.",
          security: [{ bearerAuth: [] }],
          parameters: [idempotencyKey],
          requestBody: {
            required: true,
            content: json(ConversationCreateRequestSchema),
          },
          responses: {
            "201": {
              description: "Created or replayed",
              content: json(ConversationSchema),
            },
            "400": { description: "Invalid body or key", content: problem },
            "401": { description: "Unauthorized", content: problem },
            "403": {
              description: "Forbidden or user not provisioned",
              content: problem,
            },
            "409": {
              description: "Key reused with changed payload",
              content: problem,
            },
            "503": { description: "Storage unavailable", content: problem },
          },
        },
      },
      "/v1/conversations/{conversationId}": {
        delete: {
          operationId: "deleteConversation",
          summary:
            "Delete owned inactive conversation and its message/run history",
          description:
            "Requires documents:read and exact actor ownership, including admins. Active leases conflict. Removes conversation, messages, runs and steps atomically; append-only usage and audit ledgers are preserved. No document deletion or provider operation is performed.",
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: "conversationId",
              in: "path",
              required: true,
              schema: { type: "string", format: "uuid" },
            },
          ],
          responses: {
            "204": { description: "Deleted" },
            "400": { description: "Invalid ID", content: problem },
            "401": { description: "Unauthorized", content: problem },
            "403": { description: "Forbidden", content: problem },
            "404": { description: "Not owned or absent", content: problem },
            "409": { description: "Active run", content: problem },
            "503": { description: "Unavailable", content: problem },
          },
        },
      },
      "/v1/conversations/{conversationId}/messages": {
        get: {
          operationId: "getConversationHistory",
          summary: "Read bounded current-authorized conversation turns",
          description:
            "Requires exact actor ownership. Returns completed evidence-bearing turns only, newest historyTurns bounded by policy (currently 24), in chronological order. Every transitive evidence stamp is reauthorized for current tenant, ACL, version, activity and quarantine. Revoked, missing-provenance and over-budget turns are omitted entirely. Failed/running/abstained turns are not a factual history. No-store; no shared plaintext cache.",
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: "conversationId",
              in: "path",
              required: true,
              schema: { type: "string", format: "uuid" },
            },
          ],
          responses: {
            "200": {
              description: "Authorized bounded history",
              content: json(ConversationHistorySchema),
            },
            "400": { description: "Invalid ID", content: problem },
            "401": { description: "Unauthorized", content: problem },
            "403": { description: "Forbidden", content: problem },
            "404": { description: "Not owned or absent", content: problem },
            "503": { description: "Unavailable", content: problem },
          },
        },
        post: {
          operationId: "createConversationMessage",
          summary:
            "Persist a user turn and execute a buffered read-only agent run",
          description:
            "Requires documents:read and conversation ownership (admins cannot bypass ownership). SSE emits status, summary-only tool_call/tool_result events, citations, optional degraded, verified token fragments, then done or error. Tool events contain no arguments or raw results. The router may propose an initial read-only catalog tool; metadata-only results may select another budgeted, schema/policy/audit-checked catalog call. Metadata is not citation evidence. Escalated or non-T0 calls fail closed; no approval-resume or side effects are available. No provisional token events are emitted. Each data field is JSON for the named event; see x-event-schema for the discriminated envelope. Answer content is released only after verification, metering and atomic final persistence. Replays reauthorize current evidence ACLs, content hashes and versions. Last-Event-ID resume is not supported: retry the POST with the original Idempotency-Key and body. Running/failed/expired keyed runs return 409, never restart; a new attempt needs a new key. Without a key, each request is a new run. Current-authorized prior turns provide bounded untrusted navigation context and an extractive rolling summary; only newly retrieved evidence can justify factual answers. Replays also reauthorize transitive memory dependencies.",
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: "conversationId",
              in: "path",
              required: true,
              schema: { type: "string", format: "uuid" },
            },
            idempotencyKey,
          ],
          requestBody: {
            required: true,
            content: json(MessageCreateRequestSchema),
          },
          responses: {
            "200": {
              description:
                "Verified SSE by default; explicit Accept: application/json returns the same persisted answer as JSON. SSE errors after headers are terminal error events (with retry advice for exhausted dependencies), not HTTP status changes. Responses are no-store.",
              headers: {
                "X-Run-Id": {
                  description: "Run identifier for metadata polling",
                  schema: { type: "string", format: "uuid" },
                },
                "Idempotency-Replayed": {
                  schema: { type: "string", enum: ["true", "false"] },
                },
              },
              content: {
                "application/json": {
                  schema: zodToJsonSchema(AgentAnswerSchema as never),
                },
                "text/event-stream": {
                  schema: { type: "string" },
                  "x-event-schema": zodToJsonSchema(
                    AgentStreamEventSchema as never,
                  ),
                },
              },
            },
            "400": {
              description: "Invalid body, key or identifier",
              content: problem,
            },
            "401": { description: "Unauthorized", content: problem },
            "403": {
              description: "Forbidden or replay evidence no longer authorized",
              content: problem,
            },
            "404": {
              description: "Conversation not owned by caller or absent",
              content: problem,
            },
            "409": {
              description:
                "Changed payload or run is running/failed/expired; run_id identifies the conflicting run",
              content: problem,
            },
            "429": {
              description:
                "Conversation depth or per-user concurrency exceeded",
              content: problem,
            },
            "503": {
              description:
                "Admission/storage unavailable, or retrieval dependencies exhausted in JSON mode",
              headers: {
                "Retry-After": {
                  schema: { type: "integer", minimum: 1, maximum: 300 },
                  description:
                    "Seconds before a new attempt; the failed run/key is never silently redispatched",
                },
              },
              content: problem,
            },
          },
        },
      },
      "/v1/runs/{runId}": {
        get: {
          operationId: "getAgentRun",
          summary: "Get actor-owned run metadata only",
          description:
            "Requires documents:read and conversation ownership. Never returns stored answers, messages, prompts or evidence text. Expired leases become failed with run_expired. Counters on abandoned runs may be incomplete and are labelled usageEstimated. Responses are no-store.",
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: "runId",
              in: "path",
              required: true,
              schema: { type: "string", format: "uuid" },
            },
          ],
          responses: {
            "200": {
              description: "Run metadata",
              content: json(AgentRunSchema),
            },
            "400": { description: "Invalid identifier", content: problem },
            "401": { description: "Unauthorized", content: problem },
            "403": { description: "Forbidden", content: problem },
            "404": {
              description: "Run not owned by caller or absent",
              content: problem,
            },
            "503": { description: "Storage unavailable", content: problem },
          },
        },
      },
      "/v1/usage": {
        get: {
          operationId: "getUsage",
          summary:
            "Tenant usage and cost, plus storage metrics (admin only, §14)",
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: "from",
              in: "query",
              schema: zodToJsonSchema(
                UsageSummaryQuerySchema.shape.from as never,
              ),
            },
            {
              name: "to",
              in: "query",
              schema: zodToJsonSchema(
                UsageSummaryQuerySchema.shape.to as never,
              ),
            },
            {
              name: "groupBy",
              in: "query",
              schema: zodToJsonSchema(
                UsageSummaryQuerySchema.shape.groupBy as never,
              ),
            },
          ],
          responses: {
            "200": {
              description: "Usage summary",
              content: json(UsageSummaryResponseSchema),
            },
            "403": {
              description: "Forbidden (admin role required)",
              content: problem,
            },
          },
        },
      },
    },
    components: {
      schemas: {
        ReadOnlyToolCall: zodToJsonSchema(ReadOnlyToolCallSchema as never),
        AgentToolEvent: zodToJsonSchema(AgentToolEventSchema as never),
      },
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      },
    },
  };
}
