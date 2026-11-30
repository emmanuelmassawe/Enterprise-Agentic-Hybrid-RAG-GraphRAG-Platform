import { describe, expect, it, vi } from "vitest";
import { GeminiLlmProvider } from "./gemini.js";
const encode = new TextEncoder();
const delta = (text: string, thought = false) => ({
  candidates: [{ content: { parts: [{ text, thought }] } }],
});
const end = {
  candidates: [{ finishReason: "STOP" }],
  usageMetadata: {
    promptTokenCount: 12,
    candidatesTokenCount: 5,
    thoughtsTokenCount: 20,
  },
};
const frames = (...items: unknown[]) =>
  items.map((value) => `data: ${JSON.stringify(value)}\r\n\r\n`).join("");
const config = { baseUrl: "https://gateway.invalid", apiKey: "synthetic" };
const request = {
  model: "configured",
  prompt: "synthetic",
  stream: true,
  ttftTimeoutMs: 800,
  timeoutMs: 30000,
  maxResponseChars: 1000,
  maxOutputTokens: 100,
  retry: false,
};
function response(text: string) {
  return new Response(text, {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("buffered Gemini provider SSE", () => {
  it("decodes split UTF8/SSE frames, excludes thoughts and counts cumulative usage once", async () => {
    let url: string | undefined;
    const source = frames(
      delta("private thoughts", true),
      delta('{"answer":"'),
      delta("Habari 🌍"),
      delta('"}'),
      end,
    );
    const bytes = encode.encode(source);
    const provider = new GeminiLlmProvider({
      ...config,
      fetchImpl: async (input) => {
        url = String(input);
        return new Response(
          new ReadableStream({
            start(controller) {
              for (let i = 0; i < bytes.length; i += 3)
                controller.enqueue(bytes.slice(i, i + 3));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const result = await provider.generate(request);
    expect(url).toContain(":streamGenerateContent?alt=sse");
    expect(result).toMatchObject({
      text: '{"answer":"Habari 🌍"}',
      inputTokens: 12,
      outputTokens: 25,
      usageEstimated: false,
      finishReason: "STOP",
    });
    expect(result.text).not.toContain("private thoughts");
    expect(result.providerTtftMs).toBeGreaterThanOrEqual(0);
  });
  it("times out if only metadata/thought frames arrive, not just when headers are slow", async () => {
    vi.useFakeTimers();
    try {
      let cancelled = false;
      const provider = new GeminiLlmProvider({
        ...config,
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  encode.encode(frames(delta("private", true))),
                );
              },
              cancel() {
                cancelled = true;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      });
      const pending = expect(provider.generate(request)).rejects.toThrow(
        "stream cancelled",
      );
      await vi.advanceTimersByTimeAsync(801);
      await pending;
      expect(cancelled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps a healthy stream alive after its first token until the distinct completion deadline", async () => {
    vi.useFakeTimers();
    try {
      const provider = new GeminiLlmProvider({
        ...config,
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encode.encode(frames(delta("hello"))));
                setTimeout(() => {
                  controller.enqueue(encode.encode(frames(end)));
                  controller.close();
                }, 1200);
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      });
      const pending = provider.generate(request);
      await vi.advanceTimersByTimeAsync(1201);
      expect((await pending).text).toBe("hello");
    } finally {
      vi.useRealTimers();
    }
  });
  it("marks missing usage/hidden-token counts estimated and never exposes thought text", async () => {
    const provider = new GeminiLlmProvider({
      ...config,
      fetchImpl: async () =>
        response(
          frames(delta("hidden thought", true), delta("hello"), {
            candidates: [{ finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 },
          }),
        ),
    });
    const result = await provider.generate(request);
    expect(result.text).toBe("hello");
    expect(result.usageEstimated).toBe(true);
    expect(result.outputTokens).toBeGreaterThan(3);
  });
  it("rejects malformed/empty/oversized/non-SSE responses without echoing source content", async () => {
    for (const fake of [
      response("data: PRIVATE invalid JSON\n\n"),
      response(frames(end)),
      response(frames(delta("x".repeat(1001)), end)),
      new Response('{"private":"response"}'),
    ]) {
      const provider = new GeminiLlmProvider({
        ...config,
        fetchImpl: async () => fake,
      });
      await expect(provider.generate(request)).rejects.toMatchObject({
        name: "GeminiError",
      });
    }
  });
  it("rejects truncated and non-STOP streams even after a visible delta", async () => {
    for (const finish of [undefined, "MAX_TOKENS", "SAFETY"]) {
      const provider = new GeminiLlmProvider({
        ...config,
        fetchImpl: async () =>
          response(
            frames(
              delta("partial"),
              ...(finish ? [{ candidates: [{ finishReason: finish }] }] : []),
            ),
          ),
      });
      await expect(provider.generate(request)).rejects.toThrow(
        "incomplete provider stream",
      );
    }
  });
  it("propagates caller cancellation before provider dispatch", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi.fn(async () => response(""));
    const provider = new GeminiLlmProvider({ ...config, fetchImpl });
    await expect(
      provider.generate({ ...request, signal: controller.signal }),
    ).rejects.toThrow("stream cancelled");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
