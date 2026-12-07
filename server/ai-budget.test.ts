import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { BudgetPolicySchema, evaluateBudget, checkBudget, type BudgetPolicy } from "./ai-budget";
import { accountAttempt, type AiAttempt, type AttemptMetadata } from "./ai-accounting";
import { MemoryStore } from "./store";
const now = new Date("2026-12-07T10:00:00Z");
const meta: AttemptMetadata = { mode: "live", operation: "drawing", endpoint: "images.generate", model: "synthetic-budget-model" };
function policy(): BudgetPolicy {
  return { dailyMicros: 300, monthlyMicros: 500, operations: { drawing: { dailyMicros: 200, monthlyMicros: 400 }, render: { dailyMicros: 300, monthlyMicros: 500 }, spec: { dailyMicros: 300, monthlyMicros: 500 }, research: { dailyMicros: 300, monthlyMicros: 500 } }, prices: [{ model: meta.model, endpoint: meta.endpoint, maxRequestMicros: 100, source: "synthetic fixture", verifiedAt: "2020-01-01T00:00:00Z", validUntil: "2099-01-01T00:00:00Z" }] };
}
function attempt(overrides: Partial<AiAttempt> = {}): AiAttempt {
  return { ...meta, id: randomUUID(), startedAt: now.toISOString(), outcome: "succeeded", finishedAt: now.toISOString(), inputTokens: null, outputTokens: null, webSearchCalls: null, errorCode: null, ceilingMicros: 100, ...overrides };
}
it("validates strict configuration and rejects duplicates, negative and fractional money", () => {
  const p = policy();
  expect(BudgetPolicySchema.safeParse(p).success).toBe(true);
  for (const invalid of [{ ...p, dailyMicros: -1 }, { ...p, monthlyMicros: 1.5 }, { ...p, prices: [...p.prices, ...p.prices] }, { ...p, prices: [{ ...p.prices[0], maxRequestMicros: 0 }] }, { ...p, extra: true }]) {
    expect(BudgetPolicySchema.safeParse(invalid).success).toBe(false);
  }
});
it("enforces global and operation daily and monthly allowances", () => {
  const p = policy();
  expect(evaluateBudget(p, [attempt()], meta, now).ceilingMicros).toBe(100);
  expect(() => evaluateBudget(p, [attempt(), attempt()], meta, now)).toThrow(/allowance/);
  expect(() => evaluateBudget(p, [attempt({ operation: "render" }), attempt({ operation: "render" }), attempt({ operation: "research" })], meta, now)).toThrow(/allowance/);
  const previous = attempt({ startedAt: "2026-12-01T00:00:00Z" });
  expect(() => evaluateBudget(p, Array.from({ length: 4 }, () => previous), meta, now)).toThrow(/allowance/);
  expect(() => evaluateBudget(p, Array.from({ length: 5 }, () => ({ ...previous, operation: "render" })), meta, now)).toThrow(/allowance/);
});
it("fails closed on missing, stale and future pricing or unknown historical exposure", () => {
  const p = policy();
  expect(() => evaluateBudget(null, [], meta, now)).toThrow(/policy/);
  expect(() => evaluateBudget(p, [], { ...meta, model: "unknown" }, now)).toThrow(/price/);
  expect(() => evaluateBudget({ ...p, prices: [{ ...p.prices[0], validUntil: now.toISOString() }] }, [], meta, now)).toThrow(/price/);
  expect(() => evaluateBudget({ ...p, prices: [{ ...p.prices[0], verifiedAt: "2027-01-01T00:00:00Z" }] }, [], meta, now)).toThrow(/price/);
  expect(() => evaluateBudget(p, [attempt({ ceilingMicros: undefined })], meta, now)).toThrow(/Unpriced/);
  expect(() => evaluateBudget(p, [attempt({ startedAt: "2026-11-01T00:00:00Z", outcome: "pending", ceilingMicros: undefined })], meta, now)).toThrow(/Unpriced/);
  expect(evaluateBudget(p, [attempt({ mode: "mock", ceilingMicros: undefined })], meta, now).ceilingMicros).toBe(100);
});
it("retains pending exposure across UTC periods and never refunds failed attempts", () => {
  const p = policy();
  expect(() => evaluateBudget(p, [attempt({ startedAt: "2026-11-30T00:00:00Z", outcome: "pending" }), attempt({ outcome: "failed" })], meta, now)).toThrow(/allowance/);
  expect(evaluateBudget(p, [attempt({ startedAt: "2026-11-30T00:00:00Z" })], meta, now).ceilingMicros).toBe(100);
  expect(() => evaluateBudget(p, [attempt({ startedAt: "2026-11-30T00:00:00Z", outcome: "uncertain" }), attempt({ outcome: "failed" })], meta, now)).toThrow(/allowance/);
});
it("blocks provider dispatch until configuration exists and consumes configured exposure", async () => {
  const store = new MemoryStore();
  const run = vi.fn().mockResolvedValue("result");
  await expect(accountAttempt(store, meta, run)).rejects.toMatchObject({ code: "AI_BUDGET_UNCONFIGURED" });
  expect(run).not.toHaveBeenCalled();
  const p = policy(); p.dailyMicros = 100;
  await store.setBudgetPolicy(p);
  const returned = await store.getBudgetPolicy(); returned!.dailyMicros = 0;
  expect((await store.getBudgetPolicy())?.dailyMicros).toBe(100);
  await expect(accountAttempt(store, meta, run)).resolves.toBe("result");
  await expect(accountAttempt(store, meta, run)).rejects.toMatchObject({ code: "AI_BUDGET_EXCEEDED" });
  expect(run).toHaveBeenCalledTimes(1);
  expect((await store.listAiAttempts(new Date(0)))[0]).toMatchObject({ ceilingMicros: 100, pricingSource: "synthetic fixture" });
  await expect(checkBudget({ getBudgetPolicy: async () => { throw new Error("offline"); }, listAiAttempts: async () => [] }, meta)).rejects.toMatchObject({ code: "AI_BUDGET_UNAVAILABLE" });
});
