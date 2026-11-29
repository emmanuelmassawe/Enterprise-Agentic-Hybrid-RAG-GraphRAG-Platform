import {
  MAX_QUEUE_MESSAGE_BYTES,
  approxMessageBytes,
  type EventsMessage,
  type WebhookMessage,
} from "@platform/contracts";
import type { EventPublisher } from "../ports/index.js";

/**
 * Cloudflare Queues producers (agent.md §4.6).
 *
 * Rules implemented here:
 *   * **one** `events` message per run/job (≈3 queue ops per query keeps the
 *     free tier viable)
 *   * messages are size-checked before send (128 KB hard limit; we cap at 64 KB)
 *   * payloads are ids/metadata only — the schemas reject anything richer
 */

export class QueueEventPublisher implements EventPublisher {
  constructor(private readonly queue: Queue) {}

  async publish(message: EventsMessage): Promise<void> {
    const bytes = approxMessageBytes(message);
    if (bytes > MAX_QUEUE_MESSAGE_BYTES) {
      // Too large means too many events in one message: split by usage events,
      // never by dropping metering (§14.1 rule 1).
      const chunks: EventsMessage[] = [];
      for (let i = 0; i < message.usageEvents.length; i += 20) {
        chunks.push({
          ...message,
          usageEvents: message.usageEvents.slice(i, i + 20),
          guardrailEvents: i === 0 ? message.guardrailEvents : [],
        });
      }
      for (const chunk of chunks) await this.queue.send(chunk);
      return;
    }
    await this.queue.send(message);
  }
}

export class QueueWebhookPublisher {
  constructor(private readonly queue: Queue) {}

  async publish(message: WebhookMessage): Promise<void> {
    if (approxMessageBytes(message) > MAX_QUEUE_MESSAGE_BYTES) {
      throw new Error("webhook payload exceeds queue message limit");
    }
    await this.queue.send(message);
  }
}

/** Recording publisher for tests: asserts message shape without a binding. */
export class RecordingEventPublisher implements EventPublisher {
  readonly messages: EventsMessage[] = [];

  async publish(message: EventsMessage): Promise<void> {
    this.messages.push(message);
  }
}
