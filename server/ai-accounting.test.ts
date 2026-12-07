import { makeCostQuote, withCostConfirmation } from "./ai-confirmation";
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { MemoryStore, PostgresStore, type Store } from "./store";
import { accountAttempt, summarizeAttempts, type AttemptMetadata } from "./ai-accounting";
import { createAiProvider } from "./ai";
import { env } from "./env";
import { Studio } from "./studio";
import { apiRouter } from "./routes";

const sdk = vi.hoisted(() => ({ generate: vi.fn(), edit: vi.fn(), chat: vi.fn(), responses: vi.fn() }));
vi.mock("openai", () => ({
  default: class { images = { generate: sdk.generate, edit: sdk.edit }; chat = { completions: { create: sdk.chat } }; responses = { create: sdk.responses }; },
  toFile: vi.fn().mockResolvedValue({}),
}));
const meta: AttemptMetadata = { mode: "live", operation: "drawing", endpoint: "images.generate", model: "synthetic" };
const since = new Date(0);
const testPolicy = { dailyMicros: 1000000, monthlyMicros: 1000000, operations: Object.fromEntries(["drawing", "render", "spec", "research"].map(k => [k, { dailyMicros: 1000000, monthlyMicros: 1000000 }])) as import("./ai-budget").BudgetPolicy["operations"], prices: ([["synthetic", "images.generate"], [env.imageModel, "images.generate"], [env.imageModel, "images.edit"], [env.textModel, "chat.completions"], [env.textModel, "responses"]] as const).map(([model, endpoint]) => ({ model, endpoint, maxRequestMicros: 100, source: "synthetic fixture", verifiedAt: "2020-01-01T00:00:00Z", validUntil: "2099-01-01T00:00:00Z" })) };

beforeEach(() => { vi.resetAllMocks(); });

async function ledgerTest(store: Store, observer: Store) {
  await store.setBudgetPolicy(testPolicy);
  const before = new Set((await observer.listAiAttempts(since)).map(a => a.id));
  const own = async () => (await observer.listAiAttempts(since)).filter(a => !before.has(a.id) && a.model === "synthetic");
  await accountAttempt(store, meta, async report => {
    expect((await own()).some(a => a.outcome === "pending")).toBe(true);
    report({ inputTokens: 12, outputTokens: 3, webSearchCalls: 0 });
    return true;
  });
  await accountAttempt(store, meta, async () => true);
  await expect(accountAttempt(store, meta, async () => { throw Object.assign(new Error("quota"), { status: 429 }); })).rejects.toThrow("quota");
  await expect(accountAttempt(store, meta, async () => { throw new Error("connection timeout"); })).rejects.toThrow("timeout");
  await expect(accountAttempt(store, meta, async report => {
    report({ inputTokens: 7, outputTokens: 2 }); throw new Error("bad response");
  })).rejects.toThrow("bad response");
  const rows = await own();
  expect(rows).toHaveLength(5);
  expect(rows.filter(a => a.outcome === "failed")).toHaveLength(2);
  expect(rows.filter(a => a.outcome === "uncertain")).toHaveLength(1);
  const summary = summarizeAttempts(rows).byOperation.drawing;
  expect(summary).toMatchObject({ attempts: 5, succeeded: 2, failed: 2, uncertain: 1, confirmedInputTokens: 19, confirmedOutputTokens: 5, unknownUsage: 3, confirmedChargesUsd: null, estimatedChargesUsd: null, unknownChargeAttempts: 5 });
  expect(new Set(rows.map(a => a.id)).size).toBe(5);
  await expect(store.finishAiAttempt(rows[0].id, { outcome: "failed", finishedAt: new Date().toISOString(), inputTokens: null, outputTokens: null, webSearchCalls: null, errorCode: "AI_REQUEST_FAILED" })).rejects.toThrow();
}
describe("AI accounting", () => {
  it("records independent attempt states without fabricating missing usage", async () => {
    const store = new MemoryStore(); await ledgerTest(store, store);
  });
  it("does not dispatch when intent cannot be persisted; leaves pending evidence when settlement fails", async () => {
    const run = vi.fn().mockResolvedValue(true);
    const budget = { getBudgetPolicy: async () => testPolicy, listAiAttempts: async () => [] };
    await expect(accountAttempt({ ...budget, beginAiAttempt: async () => { throw new Error("offline"); }, finishAiAttempt: vi.fn() }, meta, run)).rejects.toThrow("offline");
    expect(run).not.toHaveBeenCalled();
    const store = new MemoryStore();
    await store.setBudgetPolicy(testPolicy);
    await expect(accountAttempt({ ...budget, beginAiAttempt: a => store.beginAiAttempt(a), finishAiAttempt: async () => { throw new Error("offline"); } }, meta, run)).rejects.toThrow("offline");
    expect(run).toHaveBeenCalledTimes(1);
    const rows = await store.listAiAttempts(since);
    expect(rows[0].outcome).toBe("pending");
    expect(summarizeAttempts(rows).byOperation.drawing.uncertain).toBe(1);
  });
  it("accounts for each live SDK endpoint using only stubbed responses", async () => {
    const originalMode = env.aiMode, originalKey = env.openaiKey;
    env.aiMode = "live"; env.openaiKey = "synthetic-not-a-real-key";
    const store = new MemoryStore();
    try {
      await store.setBudgetPolicy(testPolicy);
      const ai = createAiProvider(store);
      sdk.generate.mockResolvedValue({ data: [{ b64_json: "YQ==" }], usage: { input_tokens: 4, output_tokens: 8 } });
      sdk.edit.mockResolvedValue({ data: [{ b64_json: "Yg==" }] });
      sdk.chat.mockResolvedValue({ choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 3, completion_tokens: 5 } });
      sdk.responses.mockRejectedValueOnce(Object.assign(new Error("unsupported"), { status: 400 }));
      sdk.responses.mockResolvedValueOnce({ output_text: "{}", output: [{ type: "web_search_call" }], usage: { input_tokens: 10, output_tokens: 2 } });
      await expect(ai.image({ kind: "drawing", prompt: "test", quality: "low" })).rejects.toMatchObject({ code: "AI_CONFIRMATION_REQUIRED" });
      expect(sdk.generate).not.toHaveBeenCalled();
      const scope = { fixture: "sdk-accounting" };
      const quote = await makeCostQuote(store, "live", scope, [
        { operation: "drawing", model: env.imageModel, endpoints: ["images.generate"], count: 1 },
        { operation: "render", model: env.imageModel, endpoints: ["images.edit"], count: 1 },
        { operation: "spec", model: env.textModel, endpoints: ["chat.completions"], count: 2 },
        { operation: "research", model: env.textModel, endpoints: ["responses"], count: 2 },
        { operation: "research", model: env.textModel, endpoints: ["chat.completions"], count: 1 },
      ]);
      await withCostConfirmation(store, "live", quote.id, scope, async () => {
      await ai.image({ kind: "drawing", prompt: "test", quality: "low" });
      await ai.image({ kind: "render", prompt: "test", quality: "low", conditioning: [{ data: Buffer.from("a"), mime: "image/png", role: "base", label: "test", directive: "test" }] });
      await ai.json("spec");
      expect((await ai.research!("fallback")).webSearch).toBe(false);
      expect((await ai.research!("search")).webSearch).toBe(true);
      sdk.chat.mockResolvedValueOnce({ choices: [{ message: { content: "invalid" } }], usage: { prompt_tokens: 11, completion_tokens: 6 } });
      await expect(ai.json("invalid")).rejects.toThrow();
      });
      const rows = await store.listAiAttempts(since);
      expect(rows).toHaveLength(7);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ operation: "drawing", endpoint: "images.generate", inputTokens: 4, outputTokens: 8 }),
        expect.objectContaining({ operation: "render", endpoint: "images.edit", inputTokens: null, outputTokens: null }),
        expect.objectContaining({ operation: "research", endpoint: "responses", outcome: "failed" }),
        expect.objectContaining({ operation: "research", endpoint: "chat.completions", outcome: "succeeded" }),
        expect.objectContaining({ operation: "research", endpoint: "responses", webSearchCalls: 1 }),
        expect.objectContaining({ operation: "spec", outcome: "failed", inputTokens: 11, outputTokens: 6 }),
      ]));
    } finally { env.aiMode = originalMode; env.openaiKey = originalKey; }
  });
  it("keeps mock accounting separate and exposes aggregate API without prompt content", async () => {
    const originalMode = env.aiMode; env.aiMode = "mock";
    try {
      const store = new MemoryStore();
      const ai = createAiProvider(store);
      await ai.image({ kind: "drawing", prompt: "private prompt", quality: "low" });
      await ai.json("private prompt");
      const res = await request(express().use("/api", apiRouter(new Studio(store, ai)))).get("/api/usage/accounting");
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ attempts: 2, coverage: "recorded_attempts_only", pricingStatus: "not_configured", byOperation: { drawing: { mockAttempts: 1, unknownChargeAttempts: 0 }, spec: { mockAttempts: 1 } } });
      expect(JSON.stringify(res.body)).not.toContain("private prompt");
      expect(sdk.generate).not.toHaveBeenCalled();
    } finally { env.aiMode = originalMode; }
  });
  it.skipIf(!process.env.KONCEPT_TEST_DATABASE_URL)("persists attempt accounting across independent PostgreSQL connections", async () => {
    const url = new URL(process.env.KONCEPT_TEST_DATABASE_URL!);
    if (url.protocol !== "postgresql:" || !["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/koncept_test" || url.username !== "koncept_test" || url.search || url.hash) throw new Error("Isolated local database required");
    const a = new PostgresStore(url.toString()), b = new PostgresStore(url.toString());
    try { await Promise.all([a.init(), b.init()]); await ledgerTest(a, b); }
    finally { await Promise.all([a.close(), b.close()]); }
  }, 30000);
});
