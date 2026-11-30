import { z } from "zod";
import type { LlmRequest, LlmResult } from "../ports/index.js";
import { GeminiError, estimateTokens } from "./gemini-common.js";
import type { Fetch } from "./gemini.js";

const Frame = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z.array(
              z.object({
                text: z.string().optional(),
                thought: z.boolean().optional(),
              }),
            ),
          })
          .optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().int().nonnegative().optional(),
      candidatesTokenCount: z.number().int().nonnegative().optional(),
      thoughtsTokenCount: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

/** Stream at the provider boundary, BUFFER at the application release boundary.
 * No delta callback can leak unverified JSON, thought text or a private draft.
 * Final cumulative usage is counted once, including billed thought tokens.
 */
export async function generateGeminiStream(options: {
  req: LlmRequest;
  url: string;
  apiKey: string;
  body: unknown;
  fetchImpl: Fetch;
  timeoutMs: number;
}): Promise<LlmResult> {
  const { req } = options;
  const maxChars = req.maxResponseChars ?? 24000;
  if (
    !Number.isSafeInteger(maxChars) ||
    maxChars < 1 ||
    maxChars > 1000000 ||
    !Number.isSafeInteger(req.ttftTimeoutMs) ||
    req.ttftTimeoutMs! < 1
  )
    throw new GeminiError(400, "invalid stream budget", false);
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(options.timeoutMs),
    ...(req.signal ? [req.signal] : []),
  ]);
  const started = performance.now();
  let firstTokenMs: number | undefined;
  let thoughtSeen = false;
  let estimatedThoughtTokens = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancelReader = () => {
    void reader?.cancel().catch(() => {});
  };
  const firstTokenTimer = setTimeout(
    () => controller.abort(),
    req.ttftTimeoutMs,
  );
  signal.addEventListener("abort", cancelReader, { once: true });
  try {
    if (signal.aborted) throw new GeminiError(504, "stream cancelled");
    const response = await options.fetchImpl(options.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": options.apiKey,
      },
      body: JSON.stringify(options.body),
      signal,
    });
    if (!response.ok)
      throw new GeminiError(response.status, "stream request failed");
    if (
      !response.headers.get("content-type")?.includes("text/event-stream") ||
      !response.body
    )
      throw new GeminiError(502, "stream response required", false);
    reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pending = "",
      data: string[] = [],
      text = "",
      finishReason = "unknown",
      bytes = 0;
    let usage: z.infer<typeof Frame>["usageMetadata"];
    const frame = () => {
      if (!data.length) return;
      const raw = data.join("\n");
      data = [];
      if (raw === "[DONE]") return;
      let parsed: z.infer<typeof Frame>;
      try {
        parsed = Frame.parse(JSON.parse(raw));
      } catch {
        throw new GeminiError(502, "invalid provider frame", false);
      }
      const candidate = parsed.candidates?.[0];
      for (const part of candidate?.content?.parts ?? [])
        if (part.thought === true) {
          thoughtSeen = true;
          estimatedThoughtTokens += estimateTokens(part.text ?? "");
        }
      const delta = (candidate?.content?.parts ?? [])
        .filter((p) => p.thought !== true)
        .map((p) => p.text ?? "")
        .join("");
      if (delta) {
        if (firstTokenMs === undefined) {
          firstTokenMs = Math.max(0, performance.now() - started);
          clearTimeout(firstTokenTimer);
        }
        text += delta;
        if (text.length > maxChars)
          throw new GeminiError(502, "stream output budget exceeded", false);
      }
      if (candidate?.finishReason) finishReason = candidate.finishReason;
      if (parsed.usageMetadata) usage = { ...usage, ...parsed.usageMetadata };
    };
    const line = (value: string) => {
      if (value.startsWith("data:")) data.push(value.slice(5).trimStart());
      else if (value.length === 0) frame();
    };
    while (true) {
      if (signal.aborted) throw new GeminiError(504, "stream cancelled");
      const next = await reader.read();
      if (signal.aborted) throw new GeminiError(504, "stream cancelled");
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > Math.max(65536, maxChars * 16))
        throw new GeminiError(502, "stream frame budget exceeded", false);
      pending += decoder.decode(next.value, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf("\n")) !== -1) {
        line(pending.slice(0, newline).replace(/\r$/, ""));
        pending = pending.slice(newline + 1);
      }
    }
    pending += decoder.decode();
    if (pending) line(pending.replace(/\r$/, ""));
    frame();
    if (firstTokenMs === undefined)
      throw new GeminiError(502, "empty provider stream", false);
    if (finishReason !== "STOP")
      throw new GeminiError(502, "incomplete provider stream", false);
    return {
      text,
      provider: "gemini",
      model: req.model,
      cached: false,
      finishReason,
      inputTokens:
        usage?.promptTokenCount ??
        estimateTokens((req.system ?? "") + req.prompt),
      outputTokens:
        (usage?.candidatesTokenCount ?? estimateTokens(text)) +
        (usage?.thoughtsTokenCount ?? estimatedThoughtTokens),
      usageEstimated:
        usage?.promptTokenCount === undefined ||
        usage?.candidatesTokenCount === undefined ||
        (thoughtSeen && usage?.thoughtsTokenCount === undefined),
      providerTtftMs: Math.ceil(firstTokenMs),
    };
  } catch (error) {
    if (error instanceof GeminiError) throw error;
    // Never include SSE, JSON, decoder or transport errors that can echo content.
    throw new GeminiError(
      signal.aborted ? 504 : 502,
      "provider stream failed",
      signal.aborted || !(error instanceof TypeError),
    );
  } finally {
    clearTimeout(firstTokenTimer);
    signal.removeEventListener("abort", cancelReader);
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
    controller.abort();
  }
}
