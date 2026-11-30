import {
  usageEventId,
  type EventsMessage,
  type GuardrailEvent,
  type UsageEvent,
  type UsageKind,
} from "@platform/contracts";
import type {
  EventPublisher,
  PriceBook,
  TenantScope,
} from "../../ports/index.js";

/**
 * Metering module (agent.md §14.3): every paid call produces a `usage_events`
 * row with a frozen price snapshot. Events are collected during a request and
 * flushed as **one** `events` queue message (§4.6) so metering never adds
 * latency to the hot path and survives Worker eviction.
 */

export interface MeteredCall {
  kind: UsageKind;
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  units?: number;
  cached?: boolean;
  /** Stable subject for the deterministic event id (runId/jobId/route). */
  subjectId: string;
  meta?: Record<string, unknown>;
}

export class RequestMeter {
  private readonly usage: UsageEvent[] = [];
  private readonly guardrails: GuardrailEvent[] = [];
  private callIndex = 0;
  private flushed = false;
  private pendingFlush?: Promise<EventsMessage | null>;

  constructor(
    private readonly scope: TenantScope,
    private readonly prices: PriceBook,
    private readonly publisher: EventPublisher,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Record one paid (or cached) call. Cached calls cost 0 but are still counted. */
  record(call: MeteredCall): UsageEvent {
    const { costMicroUsd, unitPriceSnapshot } = this.prices.costMicroUsd({
      kind: call.kind,
      provider: call.provider,
      model: call.model,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      units: call.units,
    });
    const event: UsageEvent = {
      eventId: usageEventId({
        tenantId: this.scope.tenantId,
        kind: call.kind,
        subjectId: call.subjectId,
        callIndex: this.callIndex++,
      }),
      tenantId: this.scope.tenantId,
      userId: this.scope.userId,
      ts: this.now().toISOString(),
      kind: call.kind,
      provider: call.provider,
      model: call.model,
      inputTokens: call.inputTokens ?? 0,
      outputTokens: call.outputTokens ?? 0,
      units: call.units ?? 0,
      unitPriceSnapshot,
      // A cached call spent nothing (§14.3 `cached` flag).
      costMicroUsd: call.cached ? 0 : costMicroUsd,
      cached: call.cached ?? false,
      meta: {
        requestId: this.scope.requestId,
        priceMissing: unitPriceSnapshot.missing === true,
        ...(call.meta ?? {}),
      },
    };
    this.usage.push(event);
    return event;
  }

  recordGuardrail(event: Omit<GuardrailEvent, "tenantId">): void {
    this.guardrails.push({ ...event, tenantId: this.scope.tenantId });
  }

  get events(): readonly UsageEvent[] {
    return this.usage;
  }

  totalCostMicroUsd(): number {
    return this.usage.reduce((sum, e) => sum + e.costMicroUsd, 0);
  }

  /**
   * Flush as one queue message. Idempotent by construction: the message is
   * sent at most once per request and consumers upsert by `event_id`.
   */
  async flush(
    params: { runId?: string; jobId?: string } = {},
  ): Promise<EventsMessage | null> {
    if (this.pendingFlush) return this.pendingFlush;
    if (
      this.flushed ||
      (this.usage.length === 0 && this.guardrails.length === 0)
    )
      return null;
    const message: EventsMessage = {
      version: 1,
      tenantId: this.scope.tenantId,
      runId: params.runId,
      jobId: params.jobId,
      usageEvents: [...this.usage],
      guardrailEvents: [...this.guardrails],
      producedAt: this.now().toISOString(),
    };
    this.pendingFlush = this.publisher.publish(message).then(() => {
      this.flushed = true;
      return message;
    });
    try {
      return await this.pendingFlush;
    } finally {
      this.pendingFlush = undefined;
    }
  }
}
