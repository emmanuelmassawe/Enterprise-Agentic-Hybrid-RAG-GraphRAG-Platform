import { z } from "zod";
import { UuidSchema } from "./schemas.js";

export const READ_ONLY_TOOL_NAMES = [
  "search_knowledge",
  "graph_explore",
  "get_chunks",
  "list_documents",
] as const;
export const ReadOnlyToolNameSchema = z.enum(READ_ONLY_TOOL_NAMES);
const filters = z
  .object({ documentIds: z.array(UuidSchema).min(1).max(20) })
  .strict();
/** No identity, approval tier, raw Cypher/SQL, URLs or quarantine overrides. */
export const ReadOnlyToolCallSchema = z.discriminatedUnion("name", [
  z
    .object({
      name: z.literal("search_knowledge"),
      arguments: z
        .object({
          query: z.string().trim().min(1).max(1000),
          filters: filters.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      name: z.literal("graph_explore"),
      arguments: z
        .object({
          entities: z.array(UuidSchema).min(1).max(20),
          hops: z.number().int().min(1).max(4),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      name: z.literal("get_chunks"),
      arguments: z.object({ ids: z.array(UuidSchema).min(1).max(20) }).strict(),
    })
    .strict(),
  z
    .object({
      name: z.literal("list_documents"),
      arguments: z
        .object({ limit: z.number().int().min(1).max(20).default(10) })
        .strict(),
    })
    .strict(),
]);
export type ReadOnlyToolCall = z.infer<typeof ReadOnlyToolCallSchema>;
/** Summary-only, safe for SSE and audit_log. Never include arguments/results. */
export const AgentToolEventSchema = z
  .object({
    callIndex: z.number().int().nonnegative(),
    tool: ReadOnlyToolNameSchema.nullable(),
    phase: z.enum(["started", "succeeded", "denied", "failed"]),
    tier: z.enum(["T0", "T1"]).nullable(),
    reason: z.enum([
      "ok",
      "invalid_call",
      "policy_denied",
      "budget_denied",
      "cancelled",
      "execution_failed",
    ]),
    resultCount: z.number().int().nonnegative().max(100),
  })
  .strict();
export type AgentToolEvent = z.infer<typeof AgentToolEventSchema>;
