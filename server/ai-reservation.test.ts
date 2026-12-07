import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { accountAttempt, type AttemptMetadata, type AiAttemptResult } from "./ai-accounting";
import type { BudgetPolicy } from "./ai-budget";
import { MemoryStore, PostgresStore, type Store } from "./store";

async function race(a: Store, b: Store) {
  const model = "reservation-" + randomUUID();
  const meta: AttemptMetadata = { mode: "live", operation: "drawing", endpoint: "images.generate", model };
  const allowance = { dailyMicros: 100, monthlyMicros: 100 };
  const policy: BudgetPolicy = { ...allowance, operations: { drawing: allowance, render: allowance, spec: allowance, research: allowance }, prices: [{ model, endpoint: meta.endpoint, maxRequestMicros: 100, source: "synthetic fixture", verifiedAt: "2020-01-01T00:00:00Z", validUntil: "2099-01-01T00:00:00Z" }] };
  await a.setBudgetPolicy(policy);
  expect(await b.getBudgetPolicy()).toEqual(policy);
  let calls = 0;
  const contenders = Array.from({ length: 12 }, (_, i) => accountAttempt(i % 2 ? a : b, meta, async report => {
    calls++;
    const rows = (await b.listAiAttempts(new Date(0))).filter(x => x.model === model);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "pending", ceilingMicros: 100 });
    report({ inputTokens: 2, outputTokens: 3 });
    return "synthetic";
  }));
  const results = await Promise.allSettled(contenders);
  expect(results.filter(x => x.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(x => x.status === "rejected")).toHaveLength(11);
  for (const x of results) if (x.status === "rejected") expect(x.reason).toMatchObject({ code: "AI_BUDGET_EXCEEDED" });
  expect(calls).toBe(1);
  const rows = (await b.listAiAttempts(new Date(0))).filter(x => x.model === model);
  expect(rows).toHaveLength(1);
  const row = rows[0];
  expect(row.outcome).toBe("succeeded");
  const settlement: AiAttemptResult = { outcome: "succeeded", finishedAt: row.finishedAt!, inputTokens: row.inputTokens, outputTokens: row.outputTokens, webSearchCalls: row.webSearchCalls, errorCode: row.errorCode };
  await Promise.all([a.finishAiAttempt(row.id, settlement), b.finishAiAttempt(row.id, settlement)]);
  await expect(b.finishAiAttempt(row.id, { ...settlement, outputTokens: 999 })).rejects.toThrow(/Conflicting/);
  expect((await a.listAiAttempts(new Date(0))).find(x => x.id === row.id)).toEqual(row);
  await expect(accountAttempt(b, meta, async () => { calls++; })).rejects.toMatchObject({ code: "AI_BUDGET_EXCEEDED" });
  expect(calls).toBe(1);
}
it("admits exactly one concurrent request in memory", async () => {
  const store = new MemoryStore();
  await race(store, store);
});
it.skipIf(!process.env.KONCEPT_RESERVATION_TEST_DATABASE_URL)("admits exactly one concurrent request across independent PostgreSQL connections", async () => {
  const url = new URL(process.env.KONCEPT_RESERVATION_TEST_DATABASE_URL!);
  if (url.protocol !== "postgresql:" || !["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/koncept_reservation_test" || url.username !== "koncept_test" || url.search || url.hash) throw new Error("Dedicated local reservation database required");
  const a = new PostgresStore(url.toString()), b = new PostgresStore(url.toString());
  try { await Promise.all([a.init(), b.init()]); await race(a, b); }
  finally { await Promise.all([a.close(), b.close()]); }
}, 30000);
