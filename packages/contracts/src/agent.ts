import { AgentToolEventSchema } from "./tools.js";
import { z } from "zod";
import {
  AGENT_RUN_STATUSES,
  AGENT_STATES,
  AGENT_STEP_KINDS,
  DEGRADED_STEPS,
  RETRIEVAL_ROUTES,
} from "./enums.js";
import { UuidSchema } from "./schemas.js";

/** Claims may cite only chunks retrieved and ACL-checked for this run. */
export const CitationSchema = z.object({
  chunkId: UuidSchema,
  documentId: UuidSchema,
  page: z.number().int().positive().nullable(),
});
export type Citation = z.infer<typeof CitationSchema>;

export const AgentAnswerSchema = z
  .object({
    answer: z.string(),
    citations: z.array(CitationSchema).max(100),
    route: z.enum(RETRIEVAL_ROUTES),
    confidence: z.number().finite().min(0).max(1),
    abstained: z.boolean(),
    degraded: z.array(z.enum(DEGRADED_STEPS)),
    followups: z.array(z.string().min(1).max(1000)).max(5).optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.abstained &&
      (value.citations.length > 0 || value.confidence !== 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Abstentions cannot claim evidence or confidence",
      });
    }
  });
export type AgentAnswer = z.infer<typeof AgentAnswerSchema>;

/** Clients cannot set tenant/user IDs or submit privileged message roles. */
export const ConversationCreateRequestSchema = z
  .object({ title: z.string().trim().min(1).max(200).optional() })
  .strict();
export const ConversationSchema = z.object({
  id: UuidSchema,
  title: z.string().nullable(),
  createdAt: z.string().datetime(),
});
export const MessageCreateRequestSchema = z
  .object({
    content: z.string().trim().min(1).max(1000),
  })
  .strict();

/** Metadata only: deliberately no free-form `summary` that could leak prompts. */
export const AgentStepSchema = z.object({
  idx: z.number().int().nonnegative(),
  kind: z.enum(AGENT_STEP_KINDS),
  state: z.enum(AGENT_STATES),
  latencyMs: z.number().int().nonnegative(),
});
export const AgentRunSchema = z.object({
  id: UuidSchema,
  conversationId: UuidSchema,
  status: z.enum(AGENT_RUN_STATUSES),
  route: z.enum(RETRIEVAL_ROUTES).nullable(),
  steps: z.array(AgentStepSchema),
  tools: z.array(AgentToolEventSchema).max(64),
  latencyMs: z.number().int().nonnegative().nullable(),
  guardStats: z.object({
    tier0Ms: z.number().int().nonnegative(),
    tier1Invoked: z.boolean(),
  }),
  llmCalls: z.number().int().nonnegative(),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  costMicroUsd: z.number().int().nonnegative(),
  degraded: z.array(z.enum(DEGRADED_STEPS)),
  usageEstimated: z.boolean(),
  createdAt: z.string().datetime(),
  errorCode: z.string().nullable(),
});

export const ConversationHistorySchema = z.object({
  turns: z
    .array(
      z.object({
        runId: UuidSchema,
        createdAt: z.string().datetime(),
        question: z.string(),
        answer: AgentAnswerSchema,
      }),
    )
    .max(100),
});

/** Read-only Phase-3 event payloads; approval events arrive with HITL in Phase 4.
 * `token` is a bounded fragment of the persisted, verified final answer, never
 * a provisional provider token. `done` is the authoritative complete answer. Never render model HTML as trusted markup.
 */
export const AgentStreamEventSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("tool_call"), data: AgentToolEventSchema }),
  z.object({ event: z.literal("tool_result"), data: AgentToolEventSchema }),
  z.object({
    event: z.literal("status"),
    data: z.object({
      state: z.enum(AGENT_STATES),
      runId: UuidSchema.optional(),
    }),
  }),
  z.object({ event: z.literal("token"), data: z.object({ text: z.string() }) }),
  z.object({
    event: z.literal("citations"),
    data: z.object({ citations: z.array(CitationSchema) }),
  }),
  z.object({
    event: z.literal("degraded"),
    data: z.object({ steps: z.array(z.enum(DEGRADED_STEPS)) }),
  }),
  z.object({ event: z.literal("done"), data: AgentAnswerSchema }),
  z.object({
    event: z.literal("error"),
    data: z.object({
      code: z.string(),
      requestId: z.string(),
      retryAfterSeconds: z.number().int().min(1).max(300).optional(),
    }),
  }),
]);
export type AgentStreamEvent = z.infer<typeof AgentStreamEventSchema>;
