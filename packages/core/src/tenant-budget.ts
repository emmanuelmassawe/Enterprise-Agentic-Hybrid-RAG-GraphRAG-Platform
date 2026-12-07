/** Pure reservation ledger foundation, NOT globally durable enforcement.
 * The future DO must serialize/persist every transition before dispatch.
 * Never garbage-collect active reservations based on elapsed wall time: an
 * in-flight provider may still bill after the caller times out.
 */
export interface BudgetReservation {
  id: string;
  amount: number;
  status: "reserved" | "settled" | "released";
  actual?: number;
}
export interface TenantBudgetState {
  limit: number;
  spent: number;
  entries: readonly BudgetReservation[];
}
const invalid = (): never => {
  throw new Error("invalid_budget_transition");
};
const money = (n: number) => Number.isSafeInteger(n) && n >= 0;
function validate(state: TenantBudgetState): void {
  if (!money(state.limit) || !money(state.spent) || state.entries.length > 4096)
    return invalid();
  const ids = new Set<string>();
  let total = state.spent;
  let settled = 0;
  for (const entry of state.entries) {
    if (
      !/^[A-Za-z0-9_-]{8,128}$/.test(entry.id) ||
      ids.has(entry.id) ||
      !money(entry.amount) ||
      !["reserved", "settled", "released"].includes(entry.status)
    )
      return invalid();
    if (entry.status === "settled" && !money(entry.actual!)) return invalid();
    if (entry.status !== "settled" && entry.actual !== undefined)
      return invalid();
    if (entry.status === "settled") {
      settled += entry.actual!;
      if (!money(settled)) return invalid();
    }
    ids.add(entry.id);
    if (entry.status === "reserved") total += entry.amount;
    if (!Number.isSafeInteger(total)) return invalid();
  }
  if (settled !== state.spent) return invalid();
}
export function reservedMicroUsd(state: TenantBudgetState): number {
  validate(state);
  return state.entries.reduce(
    (sum, entry) => sum + (entry.status === "reserved" ? entry.amount : 0),
    0,
  );
}
export function reserveTenantBudget(
  state: TenantBudgetState,
  id: string,
  amount: number,
): {
  state: TenantBudgetState;
  allowed: boolean;
  replayed: boolean;
  reason?: "exhausted" | "closed" | "capacity";
} {
  validate(state);
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id) || !money(amount) || amount === 0)
    return invalid();
  const previous = state.entries.find((e) => e.id === id);
  if (previous) {
    if (previous.amount !== amount) return invalid();
    return {
      state,
      allowed: previous.status === "reserved",
      replayed: true,
      ...(previous.status !== "reserved" ? { reason: "closed" as const } : {}),
    };
  }
  if (state.entries.length === 4096)
    return { state, allowed: false, replayed: false, reason: "capacity" };
  // Subtraction avoids overflowing JS's safe integer range on requested cost.
  if (amount > state.limit - state.spent - reservedMicroUsd(state))
    return { state, allowed: false, replayed: false, reason: "exhausted" };
  return {
    state: {
      ...state,
      entries: [...state.entries, { id, amount, status: "reserved" }],
    },
    allowed: true,
    replayed: false,
  };
}
export function settleTenantBudget(
  state: TenantBudgetState,
  id: string,
  actual: number,
): TenantBudgetState {
  validate(state);
  if (!money(actual)) return invalid();
  const entry = state.entries.find((e) => e.id === id);
  if (!entry || entry.status === "released") return invalid();
  if (entry.status === "settled") {
    if (entry.actual !== actual) return invalid();
    return state;
  }
  if (!money(state.spent + actual)) return invalid();
  // Record real overage; NEVER drop a provider charge to pretend the cap held.
  // Future reservations are blocked when actual exceeds the original ceiling.
  const next: TenantBudgetState = {
    ...state,
    spent: state.spent + actual,
    entries: state.entries.map((e) =>
      e.id === id ? { ...e, status: "settled", actual } : e,
    ),
  };
  validate(next);
  return next;
}
export function releaseTenantBudget(
  state: TenantBudgetState,
  id: string,
): TenantBudgetState {
  validate(state);
  const entry = state.entries.find((e) => e.id === id);
  if (!entry || entry.status === "settled") return invalid();
  if (entry.status === "released") return state;
  // Only the coordinator may release when dispatch is confirmed NOT to occur.
  return {
    ...state,
    entries: state.entries.map((e) =>
      e.id === id ? { ...e, status: "released" } : e,
    ),
  };
}
