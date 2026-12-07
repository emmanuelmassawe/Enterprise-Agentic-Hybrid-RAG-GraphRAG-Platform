import { z } from "zod";
import { UuidSchema } from "./schemas.js";

/** Metadata only: approval payload/email bodies/corrections/audit meta excluded. */
export const ConsoleViewSchema = z.enum(["approvals", "review-queue", "audit"]);
export type ConsoleView = z.infer<typeof ConsoleViewSchema>;
export const ConsoleQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();
export const ConsoleEntrySchema = z.object({
  id: UuidSchema,
  kind: z.string().min(1).max(128),
  status: z.enum([
    "pending",
    "approved",
    "rejected",
    "expired",
    "cancelled",
    "executed",
    "failed",
    "open",
    "claimed",
    "resolved",
    "dismissed",
    "recorded",
  ]),
  createdAt: z.string().datetime({ offset: true }),
  tier: z.enum(["T0", "T1", "T2", "T3"]).optional(),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
});
export const ConsoleListResponseSchema = z.object({
  items: z.array(ConsoleEntrySchema).max(50),
  nextCursor: z.string().max(512).nullable(),
});
export type ConsoleEntry = z.infer<typeof ConsoleEntrySchema>;
export type ConsoleListResponse = z.infer<typeof ConsoleListResponseSchema>;
export type ConsoleQuery = z.infer<typeof ConsoleQuerySchema>;
