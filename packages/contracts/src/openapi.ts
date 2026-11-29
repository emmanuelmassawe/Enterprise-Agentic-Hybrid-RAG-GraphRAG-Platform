import { zodToJsonSchema } from "zod-to-json-schema";
import {
  HealthResponseSchema,
  ReadyResponseSchema,
  WarmupResponseSchema,
} from "./schemas.js";

/**
 * OpenAPI 3.1 document generated from the Zod schemas (agent.md §11:
 * "OpenAPI generated from schemas"; CI fails on drift via
 * `openapi:check`). Phase 0 documents the edge contract only; feature
 * endpoints are added in their phase.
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
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      },
    },
  };
}
