import { AgentAvailabilityFailure } from "../modules/agent/run.js";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  AgentStreamEventSchema,
  ConversationCreateRequestSchema,
  IdempotencyKeySchema,
  MessageCreateRequestSchema,
  UuidSchema,
  problemResponse,
  type AgentStreamEvent,
} from "@platform/contracts";
import type { ApiApp, ApiVariables } from "../context.js";
import { scopeFromContext } from "../context.js";
import { hasPermission } from "../auth/permissions.js";
import type { ApiDeps } from "../deps.js";
import { ConversationError } from "../ports/index.js";
import {
  createConversation,
  executeMessage,
  prepareMessage,
  publicRun,
} from "../modules/conversations/service.js";

import { authorizedHistory } from "../modules/conversations/memory.js";

function problemFor(error: unknown, retryAfterSeconds: number): Response {
  if (error instanceof ConversationError) {
    const response = problemResponse(
      error.code,
      undefined,
      error.runId ? { run_id: error.runId } : {},
    );
    if (response.status === 503)
      response.headers.set("retry-after", String(retryAfterSeconds));
    return response;
  }
  const response = problemResponse(
    "service_unavailable",
    "conversation service is temporarily unavailable",
    { retry_after_s: retryAfterSeconds },
  );
  response.headers.set("retry-after", String(retryAfterSeconds));
  return response;
}
export function conversationsRouter(deps: ApiDeps): ApiApp {
  const app = new Hono<{ Variables: ApiVariables }>();
  app.use("*", async (c, next) => {
    c.header("cache-control", "no-store");
    await next();
  });
  app.post("/", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    if (!hasPermission(scope.role, "documents:read"))
      return problemResponse("forbidden");
    const input = ConversationCreateRequestSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    const key = IdempotencyKeySchema.optional().safeParse(
      c.req.header("idempotency-key"),
    );
    if (!input.success || !key.success)
      return problemResponse("validation_failed");
    try {
      return c.json(
        await createConversation(deps, scope, input.data.title, key.data),
        201,
      );
    } catch (error) {
      return problemFor(error, deps.policies.agent.fallback.retryAfterSeconds);
    }
  });
  app.get("/:conversationId/messages", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    if (!hasPermission(scope.role, "documents:read"))
      return problemResponse("forbidden");
    const id = UuidSchema.safeParse(c.req.param("conversationId"));
    if (!id.success) return problemResponse("validation_failed");
    try {
      const turns = await authorizedHistory(
        deps,
        scope,
        deps.backend.conversations.forTenant(scope),
        id.data.toLowerCase(),
        c.req.raw.signal,
      );
      return c.json({
        turns: turns.reverse().map((t) => ({
          runId: t.runId,
          createdAt: t.createdAt,
          question: t.question,
          answer: t.answer,
        })),
      });
    } catch (error) {
      return problemFor(error, deps.policies.agent.fallback.retryAfterSeconds);
    }
  });
  app.delete("/:conversationId", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    if (!hasPermission(scope.role, "documents:read"))
      return problemResponse("forbidden");
    const id = UuidSchema.safeParse(c.req.param("conversationId"));
    if (!id.success) return problemResponse("validation_failed");
    try {
      await deps.backend.conversations
        .forTenant(scope)
        .delete(id.data.toLowerCase());
      return c.body(null, 204);
    } catch (error) {
      return problemFor(error, deps.policies.agent.fallback.retryAfterSeconds);
    }
  });
  app.post("/:conversationId/messages", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    if (!hasPermission(scope.role, "documents:read"))
      return problemResponse("forbidden");
    const id = UuidSchema.safeParse(c.req.param("conversationId"));
    const input = MessageCreateRequestSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    const key = IdempotencyKeySchema.optional().safeParse(
      c.req.header("idempotency-key"),
    );
    if (!id.success || !input.success || !key.success)
      return problemResponse("validation_failed");
    let prepared;
    try {
      prepared = await prepareMessage(
        deps,
        scope,
        id.data.toLowerCase(),
        input.data.content,
        key.data,
      );
    } catch (error) {
      return problemFor(error, deps.policies.agent.fallback.retryAfterSeconds);
    }
    c.header("x-run-id", prepared.run.id);
    c.header("idempotency-replayed", String(!prepared.created));
    // Explicit JSON negotiation permits a real HTTP 503 after the ladder is
    // exhausted. An SSE stream already committed to 200 cannot change status;
    // it uses a terminal error with the same retry hint, never a fake `done`.
    if (
      c.req
        .header("accept")
        ?.split(",")
        .some((value) => value.split(";")[0]?.trim() === "application/json")
    ) {
      try {
        const answer = await executeMessage(
          deps,
          scope,
          prepared,
          async () => {},
          c.req.raw.signal,
        );
        return c.json(answer);
      } catch (error) {
        return problemFor(
          error,
          deps.policies.agent.fallback.retryAfterSeconds,
        );
      }
    }
    const response = streamSSE(c, async (stream) => {
      const controller = new AbortController();
      stream.onAbort(() => controller.abort());
      const signal = AbortSignal.any([c.req.raw.signal, controller.signal]);
      let sequence = 0;
      const emit = async (event: AgentStreamEvent) => {
        if (signal.aborted) throw new Error("cancelled");
        const parsed = AgentStreamEventSchema.parse(event);
        await stream.writeSSE({
          id: `${prepared.run.id}:${sequence++}`,
          event: parsed.event,
          data: JSON.stringify(parsed.data),
        });
      };
      try {
        await emit({
          event: "status",
          data: { state: "route", runId: prepared.run.id },
        });
        const answer = await executeMessage(
          deps,
          scope,
          prepared,
          (step) =>
            emit({
              event: "status",
              data: { state: step.state, runId: prepared.run.id },
            }),
          signal,
          (event) =>
            emit({
              event: event.phase === "started" ? "tool_call" : "tool_result",
              data: event,
            }),
        );
        if (answer.degraded.length)
          await emit({ event: "degraded", data: { steps: answer.degraded } });
        await emit({
          event: "citations",
          data: { citations: answer.citations },
        });
        // Only persisted, verified, reauthorized text can leave the service.
        // This is verified-output streaming, not provider first-token streaming.
        // Splitting by Unicode codepoints avoids broken surrogate pairs.
        const points = Array.from(answer.answer);
        const size = deps.policies.agent.conversation.streamChunkChars;
        for (let offset = 0; offset < points.length; offset += size)
          await emit({
            event: "token",
            data: { text: points.slice(offset, offset + size).join("") },
          });
        await emit({ event: "done", data: answer });
      } catch (error) {
        // No provider/SQL messages or partial drafts cross the SSE boundary.
        await prepared.store
          .fail(prepared.run.id, signal.aborted ? "cancelled" : "run_failed")
          .catch(() => {});
        if (
          !signal.aborted &&
          error instanceof AgentAvailabilityFailure &&
          error.degraded.length
        )
          await emit({
            event: "degraded",
            data: { steps: error.degraded },
          }).catch(() => {});
        if (!signal.aborted)
          await emit({
            event: "error",
            data: {
              code: "service_unavailable",
              requestId: scope.requestId,
              ...(error instanceof AgentAvailabilityFailure
                ? {
                    retryAfterSeconds:
                      deps.policies.agent.fallback.retryAfterSeconds,
                  }
                : {}),
            },
          }).catch(() => {});
      }
    });
    response.headers.set("cache-control", "no-store");
    response.headers.set("x-accel-buffering", "no");
    return response;
  });
  return app;
}
export function runsRouter(deps: ApiDeps): ApiApp {
  const app = new Hono<{ Variables: ApiVariables }>();
  app.get("/:runId", async (c) => {
    c.header("cache-control", "no-store");
    const scope = scopeFromContext(c.get("tenantContext"));
    if (!hasPermission(scope.role, "documents:read"))
      return problemResponse("forbidden");
    const id = UuidSchema.safeParse(c.req.param("runId"));
    if (!id.success) return problemResponse("validation_failed");
    try {
      const run = await deps.backend.conversations
        .forTenant(scope)
        .getRun(id.data.toLowerCase());
      return run ? c.json(publicRun(run)) : problemResponse("not_found");
    } catch (error) {
      return problemFor(error, deps.policies.agent.fallback.retryAfterSeconds);
    }
  });
  return app;
}
