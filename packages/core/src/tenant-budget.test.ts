import { describe, it, expect } from "vitest";
import {
  reserveTenantBudget as reserve,
  settleTenantBudget as settle,
  releaseTenantBudget as release,
  reservedMicroUsd,
  type TenantBudgetState,
} from "./tenant-budget.js";
const initial = (): TenantBudgetState => ({
  limit: 100,
  spent: 0,
  entries: [],
});
describe("pure tenant reservation ledger (not a durable object)", () => {
  it("reserves pre-spend without mutating input and denies oversubscription", () => {
    const before = initial();
    const first = reserve(before, "request_1", 70);
    expect(before.entries).toHaveLength(0);
    expect(first.allowed).toBe(true);
    expect(reserve(first.state, "request_2", 31).allowed).toBe(false);
    expect(reserve(first.state, "request_2", 30).allowed).toBe(true);
  });
  it("replays identical reservation and rejects conflicting idempotency amounts", () => {
    const state = reserve(initial(), "request_1", 40).state;
    expect(reserve(state, "request_1", 40)).toMatchObject({
      state,
      allowed: true,
      replayed: true,
    });
    expect(() => reserve(state, "request_1", 41)).toThrow();
  });
  it("settles once, releases unspent slack, and never reopens settled request", () => {
    const state = settle(
      reserve(initial(), "request_1", 70).state,
      "request_1",
      40,
    );
    expect(state.spent).toBe(40);
    expect(reservedMicroUsd(state)).toBe(0);
    expect(settle(state, "request_1", 40)).toBe(state);
    expect(() => settle(state, "request_1", 39)).toThrow();
    expect(reserve(state, "request_1", 70)).toMatchObject({
      allowed: false,
      reason: "closed",
    });
    expect(reserve(state, "request_2", 60).allowed).toBe(true);
  });
  it("records actual overage honestly and blocks more spend", () => {
    const state = settle(
      reserve(initial(), "request_1", 80).state,
      "request_1",
      120,
    );
    expect(state.spent).toBe(120);
    expect(reserve(state, "request_2", 1).allowed).toBe(false);
  });
  it("releases confirmed-undispatched reservation without resurrecting it", () => {
    const state = release(
      reserve(initial(), "request_1", 80).state,
      "request_1",
    );
    expect(release(state, "request_1")).toBe(state);
    expect(reservedMicroUsd(state)).toBe(0);
    expect(reserve(state, "request_1", 80).allowed).toBe(false);
    expect(() => settle(state, "request_1", 1)).toThrow();
  });
  it.each([-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects unsafe cost %s",
    (cost) => {
      expect(() => reserve(initial(), "request_1", cost)).toThrow();
    },
  );
  it("validates corrupted persisted state and arithmetic", () => {
    expect(() =>
      reserve({ ...initial(), spent: -1 }, "request_1", 1),
    ).toThrow();
    expect(() =>
      reserve(
        {
          ...initial(),
          entries: [
            { id: "request_1", amount: 1, status: "reserved" },
            { id: "request_1", amount: 1, status: "reserved" },
          ],
        },
        "request_2",
        1,
      ),
    ).toThrow();
    expect(() => release(initial(), "unknown_1")).toThrow();
    expect(() =>
      reserve({ ...initial(), spent: 10 }, "request_1", 1),
    ).toThrow();
  });
  it("sequential reservation schedule never exceeds cap when actual <= reservation", () => {
    let state = initial();
    for (let i = 0; i < 80; i++) {
      const id = `request_${i}`;
      const amount = (i % 13) + 1;
      const result = reserve(state, id, amount);
      state = result.state;
      if (result.allowed) state = settle(state, id, Math.floor(amount / 2));
      expect(state.spent + reservedMicroUsd(state)).toBeLessThanOrEqual(
        state.limit,
      );
    }
  });
});
