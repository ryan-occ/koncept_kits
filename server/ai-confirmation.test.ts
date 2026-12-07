import { describe, expect, it } from "vitest";
import { MemoryStore, PostgresStore, type Store } from "./store";
import { authorizeAttempt, makeCostQuote, withCostConfirmation, type PlannedItem } from "./ai-confirmation";
import { accountAttempt, type AttemptMetadata } from "./ai-accounting";
import type { BudgetPolicy } from "./ai-budget";

const allowance = { dailyMicros: 1000000, monthlyMicros: 1000000 };
const policy: BudgetPolicy = { ...allowance, operations: { drawing: allowance, render: allowance, spec: allowance, research: allowance }, prices: [{ model: "confirmation-fixture", endpoint: "images.generate", maxRequestMicros: 100, source: "synthetic fixture", verifiedAt: "2020-01-01T00:00:00Z", validUntil: "2099-01-01T00:00:00Z" }] };
const meta: AttemptMetadata = { mode: "live", operation: "drawing", model: "confirmation-fixture", endpoint: "images.generate" };
const plan: PlannedItem[] = [{ operation: "drawing", model: meta.model, endpoints: [meta.endpoint], count: 2 }];
const scope = { build: 1, config: { paint: "orange" }, action: "drawings" };
async function safeguards(a: Store, b: Store) {
  await a.setBudgetPolicy(policy);
  const q = await makeCostQuote(a, "live", scope, plan);
  expect(q.totalMicros).toBe(200);
  expect(q.items[0].count).toBe(2);
  let dispatches = 0;
  const call = () => accountAttempt(a, meta, async () => ++dispatches, authorizeAttempt(meta));
  await expect(withCostConfirmation(b, "live", undefined, scope, call)).rejects.toMatchObject({ code: "AI_CONFIRMATION_REQUIRED" });
  await expect(withCostConfirmation(b, "live", q.id, { ...scope, config: { paint: "black" } }, call)).rejects.toMatchObject({ code: "AI_CONFIRMATION_REQUIRED" });
  expect(dispatches).toBe(0);
  const results = await Promise.allSettled([a,b].map(store => withCostConfirmation(store, "live", q.id, scope, async () => {
    await call(); await call();
    await expect(async () => call()).rejects.toMatchObject({ code: "AI_CONFIRMATION_REQUIRED" });
  })));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(dispatches).toBe(2);
  await expect(withCostConfirmation(b, "live", q.id, scope, call)).rejects.toMatchObject({ code: "AI_CONFIRMATION_REQUIRED" });
  const expired = await makeCostQuote(a, "live", scope, plan, new Date(Date.now()-360000));
  await expect(withCostConfirmation(b, "live", expired.id, scope, call)).rejects.toMatchObject({ code: "AI_CONFIRMATION_REQUIRED" });
  const stale = await makeCostQuote(a, "live", scope, plan);
  await a.setBudgetPolicy({ ...policy, dailyMicros: 900000 });
  await expect(withCostConfirmation(b, "live", stale.id, scope, call)).rejects.toMatchObject({ code: "AI_CONFIRMATION_REQUIRED" });
  const current = await makeCostQuote(a, "live", scope, plan);
  await withCostConfirmation(b, "live", current.id, scope, async () => {
    await a.setBudgetPolicy(policy);
    await expect(call()).rejects.toMatchObject({ code: "AI_CONFIRMATION_REQUIRED" });
  });
  expect(dispatches).toBe(2);
}
describe("cost confirmation", () => {
  it("rejects altered, expired, replayed and stale quotes and bounds concurrent dispatch", async () => {
    const a = new MemoryStore(); await safeguards(a,a);
  });
  it.skipIf(!process.env.KONCEPT_CONFIRMATION_TEST_DATABASE_URL)("enforces single-use and policy fencing across independent PostgreSQL stores", async () => {
    const url = new URL(process.env.KONCEPT_CONFIRMATION_TEST_DATABASE_URL!);
    if (url.protocol !== "postgresql:" || !["localhost","127.0.0.1"].includes(url.hostname) || url.pathname !== "/koncept_confirmation_test" || url.username !== "koncept_test" || url.search || url.hash) throw new Error("Isolated local database required");
    const a = new PostgresStore(url.toString()), b = new PostgresStore(url.toString());
    try { await Promise.all([a.init(),b.init()]); await safeguards(a,b); }
    finally { await Promise.all([a.close(),b.close()]); }
  }, 30000);
});
