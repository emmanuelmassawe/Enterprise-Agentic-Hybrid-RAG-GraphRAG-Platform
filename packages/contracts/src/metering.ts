import { z } from "zod";
import { USAGE_KINDS } from "./enums.js";
import { UuidSchema } from "./schemas.js";

/**
 * Metering contract (agent.md §14.3): one `usage_events` row per paid call,
 * with a **price snapshot** taken from `policies/prices.yaml` at call time so
 * historical cost stays correct after a price change.
 *
 * Costs are integer micro-dollars everywhere — never floats (§6.1).
 */

export const UsageEventSchema = z.object({
  /** Deterministic id so at-least-once queue delivery is idempotent (§4.6). */
  eventId: z.string().min(8).max(128),
  tenantId: UuidSchema,
  userId: UuidSchema.optional(),
  runId: UuidSchema.optional(),
  jobId: UuidSchema.optional(),
  ts: z.string().datetime({ offset: true }),
  kind: z.enum(USAGE_KINDS),
  provider: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(128).optional(),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  units: z.number().nonnegative().default(0),
  /** Frozen copy of the matched price rows from policies/prices.yaml. */
  unitPriceSnapshot: z.record(z.string(), z.unknown()).default({}),
  costMicroUsd: z.number().int().nonnegative(),
  cached: z.boolean().default(false),
  meta: z.record(z.string(), z.unknown()).default({}),
});
export type UsageEvent = z.infer<typeof UsageEventSchema>;

export const GuardrailEventSchema = z.object({
  eventId: z.string().min(8).max(128),
  tenantId: UuidSchema,
  runId: UuidSchema.optional(),
  jobId: UuidSchema.optional(),
  stage: z.enum(["input", "ingest", "retrieval", "output", "tool"]),
  guardId: z.string().min(1).max(64),
  verdict: z.enum(["allow", "flag", "redact", "block", "escalate"]),
  score: z.number().optional(),
  /** Reasons are codes/labels only — never raw content (§10.4). */
  reasons: z.array(z.string().max(64)).default([]),
  latencyMs: z.number().int().nonnegative().optional(),
  at: z.string().datetime({ offset: true }),
});
export type GuardrailEvent = z.infer<typeof GuardrailEventSchema>;

/**
 * `events` queue message: **one message per run/job** carrying all its events
 * (§4.6). ~3 queue operations per query keeps the free tier viable.
 */
export const EventsMessageSchema = z.object({
  version: z.literal(1),
  tenantId: UuidSchema,
  runId: UuidSchema.optional(),
  jobId: UuidSchema.optional(),
  usageEvents: z.array(UsageEventSchema).max(200),
  guardrailEvents: z.array(GuardrailEventSchema).max(200).default([]),
  producedAt: z.string().datetime({ offset: true }),
});
export type EventsMessage = z.infer<typeof EventsMessageSchema>;

/** Storage/compute metrics (§14.6: free-tier headroom dashboards). */
export const StorageMetricsSchema = z.object({
  documents: z.number().int().nonnegative(),
  activeDocuments: z.number().int().nonnegative(),
  chunks: z.number().int().nonnegative(),
  activeChunks: z.number().int().nonnegative(),
  quarantinedChunks: z.number().int().nonnegative(),
  /** Estimate from pg_total_relation_size (§6.1 capacity check). */
  bytesUsed: z.number().int().nonnegative(),
  corpusVersion: z.number().int().nonnegative(),
});
export type StorageMetrics = z.infer<typeof StorageMetricsSchema>;

export const UsageSummaryQuerySchema = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  groupBy: z.enum(["day", "kind", "model"]).default("day"),
});
export type UsageSummaryQuery = z.infer<typeof UsageSummaryQuerySchema>;

export const UsageBucketSchema = z.object({
  key: z.string(),
  costMicroUsd: z.number().int().nonnegative(),
  events: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});
export type UsageBucket = z.infer<typeof UsageBucketSchema>;

export const UsageSummaryResponseSchema = z.object({
  tenantId: UuidSchema,
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
  totalCostMicroUsd: z.number().int().nonnegative(),
  totalEvents: z.number().int().nonnegative(),
  buckets: z.array(UsageBucketSchema),
  storage: StorageMetricsSchema,
});
export type UsageSummaryResponse = z.infer<typeof UsageSummaryResponseSchema>;

/**
 * Deterministic event id: same (tenant, kind, subject, call) always yields the
 * same id, so a redelivered queue message cannot double-count cost (§4.6).
 */
export function usageEventId(params: {
  tenantId: string;
  kind: string;
  subjectId: string;
  callIndex: number;
}): string {
  return `ue_${params.tenantId}_${params.kind}_${params.subjectId}_${params.callIndex}`;
}
