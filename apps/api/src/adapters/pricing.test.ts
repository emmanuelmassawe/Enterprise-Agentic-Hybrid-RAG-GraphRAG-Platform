import { describe, expect, it } from "vitest";
import { PolicyPriceBook } from "./pricing.js";
import { loadPolicies } from "../deps.js";

/**
 * Price book (agent.md §14.1 rule 4: prices are data; §14.2: never silently $0).
 *
 * These assertions pin the *verified* Gemini rates recorded in
 * `policies/prices.yaml` (source: https://aistudio.google.com/docs/pricing,
 * fetched 2026-11-29). If Google changes a price, this test fails and the
 * reviewer must re-check the page and bump `reviewedAt` — which is exactly the
 * discipline §0.4 asks for.
 */

const policies = loadPolicies();
const book = new PolicyPriceBook(policies.prices);

describe("PolicyPriceBook", () => {
  it("prices the default embedding model at the verified rate", () => {
    expect(book.microUsdPerUnit("google", "gemini-embedding-001", "input_tokens")).toBe(0.15);
    // $0.15 per 1M tokens == 0.15 micro-USD per token.
    const cost = book.costMicroUsd({
      kind: "embedding",
      provider: "google",
      model: "gemini-embedding-001",
      inputTokens: 1_000_000,
    });
    expect(cost.costMicroUsd).toBe(150_000); // == $0.15
    expect(cost.unitPriceSnapshot.missing).toBeUndefined();
    expect(cost.unitPriceSnapshot.reviewedAt).toBe(policies.prices.reviewedAt);
  });

  it("prices the Flash-Lite tier separately for input and output", () => {
    expect(book.microUsdPerUnit("google", "gemini-3.5-flash-lite", "input_tokens")).toBe(0.3);
    expect(book.microUsdPerUnit("google", "gemini-3.5-flash-lite", "output_tokens")).toBe(2.5);
    const cost = book.costMicroUsd({
      kind: "llm",
      provider: "google",
      model: "gemini-3.5-flash-lite",
      inputTokens: 6_000, // §8.1 context budget
      outputTokens: 400,
    });
    // 6000 * 0.30 + 400 * 2.50 = 1800 + 1000 = 2800 micro == $0.0028
    expect(cost.costMicroUsd).toBe(2_800);
  });

  it("records the Workers AI guard and reranker rates from §3.4", () => {
    expect(book.microUsdPerUnit("cloudflare-workers-ai", "@cf/baai/bge-reranker-base", "input_tokens")).toBe(0.003);
    expect(book.microUsdPerUnit("cloudflare-workers-ai", "@cf/meta/llama-guard-3-8b", "input_tokens")).toBe(0.484);
    expect(book.microUsdPerUnit("cloudflare-workers-ai", "@cf/meta/llama-guard-3-8b", "output_tokens")).toBe(0.03);
  });

  it("costs zero but flags `missing` for a model with no verified row (§14.2)", () => {
    const cost = book.costMicroUsd({
      kind: "llm",
      provider: "google",
      model: "gemini-model-nobody-priced-yet",
      inputTokens: 10_000,
      outputTokens: 500,
    });
    expect(cost.costMicroUsd).toBe(0);
    expect(cost.unitPriceSnapshot.missing).toBe(true);
  });

  it("never returns a negative cost and rounds once, to integer micro-dollars", () => {
    const cost = book.costMicroUsd({
      kind: "embedding",
      provider: "google",
      model: "gemini-embedding-001",
      inputTokens: 1, // 0.15 micro -> rounds to 0, never negative
    });
    expect(cost.costMicroUsd).toBe(0);
    expect(Number.isInteger(cost.costMicroUsd)).toBe(true);
  });

  it("does not charge for a call with no billable quantity", () => {
    const cost = book.costMicroUsd({ kind: "embedding", provider: "google", model: "gemini-embedding-001" });
    expect(cost.costMicroUsd).toBe(0);
  });
});
