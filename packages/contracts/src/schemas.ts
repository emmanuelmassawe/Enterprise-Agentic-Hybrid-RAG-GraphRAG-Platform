import { z } from "zod";

/**
 * Shared Zod schemas (agent.md §11: JSON bodies validated with Zod;
 * OpenAPI generated from schemas). Phase 0 covers the edge/health contract;
 * feature schemas (documents, conversations, …) are added in their phase.
 */

export const RequestIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, "request id must be a safe token");

export const IdempotencyKeySchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, "idempotency key must be a safe token");

export const UuidSchema = z.string().uuid();

/** Trusted tenant context set by the gateway (agent.md §5.1 step 8). */
export const TenantContextSchema = z.object({
  tenantId: UuidSchema,
  userId: z.string().min(1),
  role: z.enum(["owner", "admin", "member", "viewer", "reviewer"]),
  plan: z.string().min(1),
  requestId: RequestIdSchema,
});
export type TenantContext = z.infer<typeof TenantContextSchema>;

/** Cursor pagination (agent.md §11). */
export const PaginationQuerySchema = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
  version: z.string(),
  time: z.string().datetime({ offset: true }),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const ReadyResponseSchema = z.object({
  status: z.enum(["ready", "not_ready"]),
  checks: z.record(z.string(), z.enum(["ok", "fail", "skipped"])),
});
export type ReadyResponse = z.infer<typeof ReadyResponseSchema>;

/** POST /v1/warmup — best-effort Neon/Worker warm-up (agent.md §11, §15.4). */
export const WarmupResponseSchema = z.object({
  warmed: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
});
export type WarmupResponse = z.infer<typeof WarmupResponseSchema>;
