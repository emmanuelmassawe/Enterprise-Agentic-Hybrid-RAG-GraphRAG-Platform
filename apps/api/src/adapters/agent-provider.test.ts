import { describe, expect, it, vi } from "vitest";
import { GeminiLlmProvider, GeminiEmbeddingProvider } from "./gemini.js";
import {
  GuardedEmbeddingProvider,
  QuotaGovernedEmbeddingProvider,
  QuotaGovernedLlmProvider,
} from "./guarded.js";
import { QuotaGovernor } from "../quota-governor.js";
import type { EmbeddingProvider, LlmProvider } from "../ports/index.js";

const quota = () =>
  new QuotaGovernor({
    limits: { rpm: 100, tpm: 100000, rpd: 1000 },
    share: 1,
    sleep: async () => {},
    random: () => 0,
  });
describe("agent provider boundaries", () => {
  it("classifies malformed HTTP JSON as non-transport without echoing content", async () => {
    const provider = new GeminiLlmProvider({
      baseUrl: "https://gateway.invalid",
      apiKey: "test",
      fetchImpl: async () => new Response("PRIVATE invalid JSON"),
    });
    await expect(
      provider.generate({ model: "configured", prompt: "test" }),
    ).rejects.toMatchObject({
      message: "invalid provider JSON",
      transportFailure: false,
      retryable: false,
    });
  });
  it("uses Gemini JSON mode and propagates caller cancellation and output limits", async () => {
    let sent: RequestInit | undefined;
    const provider = new GeminiLlmProvider({
      baseUrl: "https://gateway.invalid",
      apiKey: "test",
      fetchImpl: async (_url, init) => {
        sent = init;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: { parts: [{ text: '{"ok":true}' }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 },
          }),
        );
      },
    });
    const controller = new AbortController();
    await provider.generate({
      model: "configured-model",
      prompt: "data",
      system: "rules",
      maxOutputTokens: 24,
      responseMimeType: "application/json",
      signal: controller.signal,
      retry: false,
    });
    expect(JSON.parse(sent!.body as string)).toMatchObject({
      generationConfig: {
        responseMimeType: "application/json",
        maxOutputTokens: 24,
      },
    });
    expect(sent!.signal?.aborted).toBe(false);
    controller.abort();
    expect(sent!.signal?.aborted).toBe(true);
  });
  it("counts billed thinking tokens without exposing thought text", async () => {
    const provider = new GeminiLlmProvider({
      baseUrl: "https://gateway.invalid",
      apiKey: "test",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "private reasoning", thought: true },
                    { text: '{"ok":true}' },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 12,
              candidatesTokenCount: 4,
              thoughtsTokenCount: 30,
            },
          }),
        ),
    });
    const result = await provider.generate({ model: "m", prompt: "q" });
    expect(result.outputTokens).toBe(34);
    expect(result.text).toBe('{"ok":true}');
    expect(result.usageEstimated).toBe(false);
  });
  it("labels fallback usage estimates instead of claiming provider measurement", async () => {
    const provider = new GeminiLlmProvider({
      baseUrl: "https://gateway.invalid",
      apiKey: "test",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: "ok" }] }, finishReason: "STOP" },
            ],
          }),
        ),
    });
    expect(
      (
        await provider.generate({
          model: "m",
          prompt: "q",
          system: "longer rules",
        })
      ).usageEstimated,
    ).toBe(true);
  });
  it("does not retry a reserved LLM attempt on 429", async () => {
    const generate = vi.fn(async () => {
      throw Object.assign(new Error("rate limit"), {
        status: 429,
        retryable: true,
      });
    });
    const provider = new QuotaGovernedLlmProvider(
      { generate } as LlmProvider,
      quota(),
    );
    await expect(
      provider.generate({ model: "m", prompt: "q", retry: false }),
    ).rejects.toThrow("rate limit");
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it("preserves legacy retry behavior unless explicitly disabled", async () => {
    let attempts = 0;
    const q = quota();
    const result = await q.run({ tokens: 1 }, async () => {
      if (++attempts < 2) throw { status: 429 };
      return "ok";
    });
    expect(result).toBe("ok");
    expect(attempts).toBe(2);
  });
  it("passes no-retry/cancellation through BOTH embedding decorators", async () => {
    const embed = vi.fn(async () => {
      throw Object.assign(Error("429"), { status: 429, retryable: true });
    });
    const inner: EmbeddingProvider = {
      space: {
        provider: "google",
        model: "m",
        dims: 1,
        taskDoc: "RETRIEVAL_DOCUMENT",
        taskQuery: "RETRIEVAL_QUERY",
      },
      embed,
    };
    const provider = new QuotaGovernedEmbeddingProvider(
      new GuardedEmbeddingProvider(inner, {
        environment: "dev",
        llmTier: "paid",
        allowFreeTierRealData: false,
      }),
      quota(),
    );
    const signal = new AbortController().signal;
    await expect(
      provider.embed(["query"], "RETRIEVAL_QUERY", {
        signal,
        retry: false,
        timeoutMs: 17,
      }),
    ).rejects.toThrow("429");
    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed.mock.calls[0]).toEqual([
      ["query"],
      "RETRIEVAL_QUERY",
      { signal, retry: false, timeoutMs: 17 },
    ]);
  });
  it("honors embedding cancellation at the HTTP boundary", async () => {
    let sent: RequestInit | undefined;
    const provider = new GeminiEmbeddingProvider({
      baseUrl: "https://gateway.invalid",
      apiKey: "test",
      embedModel: "m",
      embedDims: 1,
      taskDoc: "RETRIEVAL_DOCUMENT",
      taskQuery: "RETRIEVAL_QUERY",
      fetchImpl: async (_url, init) => {
        sent = init;
        return new Response(JSON.stringify({ embeddings: [{ values: [1] }] }));
      },
    });
    const controller = new AbortController();
    await provider.embed(["query"], "RETRIEVAL_QUERY", {
      signal: controller.signal,
      timeoutMs: 1000,
    });
    controller.abort();
    expect(sent!.signal?.aborted).toBe(true);
  });
});
