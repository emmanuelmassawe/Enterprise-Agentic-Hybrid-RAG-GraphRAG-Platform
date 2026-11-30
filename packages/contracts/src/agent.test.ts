import { describe, expect, it } from "vitest";
import {
  AgentAnswerSchema,
  AgentStepSchema,
  AgentStreamEventSchema,
  ConversationCreateRequestSchema,
  MessageCreateRequestSchema,
} from "./agent.js";
const answer = {
  answer: "Cannot answer.",
  citations: [],
  route: "lookup",
  confidence: 0,
  abstained: true,
  degraded: [],
};
describe("agent wire contracts", () => {
  it("rejects claimed confidence/citations in an abstention", () => {
    expect(AgentAnswerSchema.safeParse(answer).success).toBe(true);
    expect(
      AgentAnswerSchema.safeParse({ ...answer, confidence: 0.7 }).success,
    ).toBe(false);
    expect(
      AgentAnswerSchema.safeParse({ ...answer, confidence: NaN }).success,
    ).toBe(false);
  });
  it("rejects tenant, user and role injection in public mutations", () => {
    expect(
      ConversationCreateRequestSchema.safeParse({
        title: "Test",
        tenantId: "forged",
      }).success,
    ).toBe(false);
    expect(
      MessageCreateRequestSchema.safeParse({ content: "hello", role: "system" })
        .success,
    ).toBe(false);
    expect(
      MessageCreateRequestSchema.safeParse({
        content: "hello",
        userId: "forged",
      }).success,
    ).toBe(false);
    expect(
      MessageCreateRequestSchema.safeParse({ content: "  " }).success,
    ).toBe(false);
    expect(MessageCreateRequestSchema.parse({ content: " Hello " })).toEqual({
      content: "Hello",
    });
  });
  it("validates provisional and terminal stream event shapes", () => {
    expect(
      AgentStreamEventSchema.safeParse({
        event: "token",
        data: { text: "hello" },
      }).success,
    ).toBe(true);
    expect(
      AgentStreamEventSchema.safeParse({ event: "done", data: answer }).success,
    ).toBe(true);
    expect(
      AgentStreamEventSchema.safeParse({
        event: "done",
        data: { text: "unverified" },
      }).success,
    ).toBe(false);
  });
  it("keeps persisted step kinds aligned with the existing DB constraint", () => {
    expect(
      AgentStepSchema.safeParse({
        idx: 0,
        kind: "grade",
        state: "rewrite",
        latencyMs: 2,
      }).success,
    ).toBe(true);
    expect(
      AgentStepSchema.safeParse({
        idx: 0,
        kind: "rewrite",
        state: "rewrite",
        latencyMs: 2,
      }).success,
    ).toBe(false);
  });
});
