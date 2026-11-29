import { z } from "zod";
import { INGEST_ERROR_CODES, INGEST_JOB_KINDS } from "./enums.js";
import { UuidSchema } from "./schemas.js";
import { INGEST_JOB_STATUSES, INGEST_STAGES } from "./documents.js";

/**
 * Queue + Workflow message contracts (agent.md §4.5 flow A, §4.6, §7.1).
 *
 * Hard rule: messages carry **ids and metadata only** — never document text,
 * prompts or PII. The Zod schemas below are the enforcement point: anything
 * that does not fit the shape is rejected before it reaches a queue.
 */

/** `ingest-jobs` message: producer = Ingestion Workflow, consumer = ingest-worker. */
export const IngestJobMessageSchema = z.object({
  kind: z.enum(INGEST_JOB_KINDS),
  versionId: UuidSchema,
  documentId: UuidSchema,
  tenantId: UuidSchema,
  /** Lets the worker send `ingest-done` back to the right instance. */
  workflowInstanceId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
  attempt: z.number().int().nonnegative().default(0),
});
export type IngestJobMessage = z.infer<typeof IngestJobMessageSchema>;

/**
 * `ingest-done` Workflow event (§4.5 A.4). Sent by ingest-worker over the
 * Workflow Events REST API; the Workflow resumes from `waitForEvent`.
 */
export const IngestDoneEventSchema = z.object({
  type: z.literal("ingest-done"),
  versionId: UuidSchema,
  tenantId: UuidSchema,
  status: z.enum(INGEST_JOB_STATUSES),
  stage: z.enum(INGEST_STAGES),
  attempts: z.number().int().nonnegative().default(0),
  errorCode: z.enum(INGEST_ERROR_CODES).optional(),
  /**
   * True when the document is searchable but its Neo4j projection is missing
   * (agent.md §7.2 `graph_pending`, ADR-0017). Reported ALONGSIDE `status: "done"`
   * on purpose: the ingestion succeeded, and calling it failed would say the
   * document is not searchable — the one thing that is not true (§7.4).
   */
  graphPending: z.boolean().optional(),
  /** Aggregate numbers only (chunk count, flagged count, tokens, cost). */
  stats: z
    .object({
      pages: z.number().int().nonnegative().optional(),
      chunks: z.number().int().nonnegative().optional(),
      reusedChunks: z.number().int().nonnegative().optional(),
      flaggedChunks: z.number().int().nonnegative().optional(),
      embeddedChunks: z.number().int().nonnegative().optional(),
      tokens: z.number().int().nonnegative().optional(),
      costMicroUsd: z.number().int().nonnegative().optional(),
      durationMs: z.number().int().nonnegative().optional(),
      // Stages 7-9 (§7.2). A job that never reached stage 7 reports zeros rather
      // than omitting the keys, so `stats.entities === 0` cannot be confused with
      // "the stage did not run" — the `stage` field answers that.
      entities: z.number().int().nonnegative().optional(),
      relations: z.number().int().nonnegative().optional(),
      entityMerges: z.number().int().nonnegative().optional(),
      adjudications: z.number().int().nonnegative().optional(),
      llmCalls: z.number().int().nonnegative().optional(),
      droppedOffOntology: z.number().int().nonnegative().optional(),
    })
    .default({}),
});
export type IngestDoneEvent = z.infer<typeof IngestDoneEventSchema>;

/** Ingestion Workflow params (§4.5 A.4). */
export const IngestionWorkflowParamsSchema = z.object({
  tenantId: UuidSchema,
  documentId: UuidSchema,
  versionId: UuidSchema,
  requestId: z.string().min(1).max(128),
  /** Bounded re-enqueue attempts on the timeout path (§4.5 A.4). */
  maxAttempts: z.number().int().min(1).max(5).default(3),
});
export type IngestionWorkflowParams = z.infer<typeof IngestionWorkflowParamsSchema>;

export const IngestionWorkflowResultSchema = z.object({
  versionId: UuidSchema,
  outcome: z.enum(["done", "searchable", "failed", "timeout"]),
  stage: z.enum(INGEST_STAGES),
  attempts: z.number().int().nonnegative(),
  errorCode: z.enum(INGEST_ERROR_CODES).optional(),
  /** Carried through from `ingest-done` so the gap is visible to whoever asked
   *  for the ingestion (ADR-0017). Absent when the graph was built. */
  graphPending: z.boolean().optional(),
});
export type IngestionWorkflowResult = z.infer<typeof IngestionWorkflowResultSchema>;

/**
 * `webhooks` queue message (§4.6): the provider event is queued only AFTER
 * signature verification in the api Worker; the consumer processes it
 * idempotently by `providerEventId`.
 */
export const WebhookMessageSchema = z.object({
  version: z.literal(1),
  provider: z.enum(["resend", "clerk"]),
  providerEventId: z.string().min(1).max(128),
  receivedAt: z.string().datetime({ offset: true }),
  /** Raw provider payload (already signature-verified). Size-capped below. */
  payload: z.record(z.string(), z.unknown()),
});
export type WebhookMessage = z.infer<typeof WebhookMessageSchema>;

/** Queue messages are capped at 128 KB (§3.3); stay far below it. */
export const MAX_QUEUE_MESSAGE_BYTES = 64 * 1024;

export function approxMessageBytes(message: unknown): number {
  return new TextEncoder().encode(JSON.stringify(message)).length;
}
