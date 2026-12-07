import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { AiError, mockImage, toAiError, type AiProvider } from "./ai";
import { MemoryStore, PostgresStore, type Store } from "./store";
import { Studio } from "./studio";
import { apiRouter } from "./routes";
import { defaultConfig } from "../shared/defaults";

async function checkRetry(first: Store, second: Store) {
  let fail = true;
  const calls: string[] = [];
  const ai: AiProvider = {
    mode: "mock",
    async image(req) {
      calls.push(req.mockLabel ?? "");
      if (fail && req.mockLabel?.endsWith("FRONT VIEW")) throw new AiError("Timeout; outcome uncertain", 502, "AI_UNCERTAIN");
      return { ...mockImage(req.mockLabel ?? "mock", req.kind), inputTokens: 0, outputTokens: 0 };
    },
    async json() { return { value: {}, inputTokens: 0, outputTokens: 0 }; },
  };
  const a = new Studio(first, ai, { dailyImageLimit: 1000 });
  const b = new Studio(second, ai, { dailyImageLimit: 1000 });
  const build = await a.createBuild("Synthetic retry test", defaultConfig());
  const id = build.id;
  try {
    await a.generateDrawings(id);
    await a.waitForJob(id);
    const initial = (await b.getBuild(id)).job!;
    expect(initial.done).toBe(true);
    expect(initial.failed).toContainEqual(expect.objectContaining({ item: "front", code: "AI_UNCERTAIN" }));
    const set = (await first.getDrawingSet(id))!;
    const side = (await first.getDrawing(set.id, "side"))!;
    const initialCalls = calls.length;
    await expect(b.retryFailed(id, initial.retry!.id, initial.startedAt, ["front"], false)).rejects.toMatchObject({ code: "RETRY_CONFIRM_REQUIRED" });
    await expect(b.retryFailed(id, initial.retry!.id, initial.startedAt, ["side"], true)).rejects.toMatchObject({ code: "RETRY_ITEMS" });
    expect(calls.length).toBe(initialCalls);
    const results = await Promise.allSettled([
      a.retryFailed(id, initial.retry!.id, initial.startedAt, ["front"], true),
      b.retryFailed(id, initial.retry!.id, initial.startedAt, ["front"], true),
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    await Promise.all([a.waitForJob(id), b.waitForJob(id)]);
    const once = (await b.getBuild(id)).job!;
    expect(once.retry?.counts.front).toBe(1);
    expect(calls.length).toBe(initialCalls + 1);
    await expect(b.retryFailed(id, initial.retry!.id, initial.startedAt, ["front"], true)).rejects.toMatchObject({ code: "RETRY_STALE" });
    await b.retryFailed(id, once.retry!.id, once.startedAt, ["front"], true);
    await b.waitForJob(id);
    const twice = (await a.getBuild(id)).job!;
    expect(twice.retry?.counts.front).toBe(2);
    expect(calls.length).toBe(initialCalls + 2);
    await expect(a.retryFailed(id, twice.retry!.id, twice.startedAt, ["front"], true)).rejects.toMatchObject({ code: "RETRY_LIMIT" });
    expect((await first.getDrawingSet(id))?.id).toBe(set.id);
    expect((await first.getDrawing(set.id, "side"))?.revision).toBe(side.revision);
    expect((await first.getDrawing(set.id, "side"))?.data).toEqual(side.data);
    expect(calls.length).toBe(initialCalls + 2);
    expect(twice.failed.some(f => f.item === "part:front")).toBe(true);
  } finally {
    await Promise.all([a.waitForJob(id), b.waitForJob(id)]);
    await first.deleteBuild(id);
  }
}

describe("controlled generation retries", () => {
  it("classifies provider failures without leaking raw upstream details", () => {
    expect(toAiError(new Error("socket connection timeout")).code).toBe("AI_UNCERTAIN");
    expect(toAiError(Object.assign(new Error("secret"), { status: 402 })).code).toBe("AI_QUOTA");
    expect(toAiError(Object.assign(new Error("limit"), { status: 429 })).code).toBe("AI_RATE_LIMIT");
    expect(toAiError(new Error("private upstream data")).message).not.toContain("private upstream data");
  });
  it("allows only explicitly authorized failed items, fences concurrent/stale requests, and persists retry limits", async () => {
    const store = new MemoryStore();
    await checkRetry(store, store);
  });
  it("stops queued work after quota rejection and does not replay it automatically", async () => {
    let calls = 0;
    const ai: AiProvider = {
      mode: "mock",
      async image() { calls++; throw new AiError("No credit", 402, "AI_QUOTA"); },
      async json() { throw new Error("Unexpected text call"); },
    };
    const studio = new Studio(new MemoryStore(), ai);
    const app = express().use("/api", apiRouter(studio));
    const build = await studio.createBuild("Quota test", defaultConfig());
    await studio.generateDrawings(build.id);
    await studio.waitForJob(build.id);
    const job = (await studio.getBuild(build.id)).job!;
    expect(job.done).toBe(true);
    expect(job.pending).toEqual([]);
    expect(job.failed).toContainEqual(expect.objectContaining({ item: "side", code: "AI_QUOTA" }));
    expect(calls).toBe(1);
    const res = await request(app).post(`/api/builds/${build.id}/jobs/retry`).send({ retryId: job.retry!.id, startedAt: job.startedAt, items: ["side"], confirm: false });
    expect(res.status).toBe(400);
    expect(calls).toBe(1);
  });
  it.skipIf(!process.env.KONCEPT_TEST_DATABASE_URL)("persists limits across separate PostgreSQL stores", async () => {
    const url = new URL(process.env.KONCEPT_TEST_DATABASE_URL!);
    if (url.protocol !== "postgresql:" || !["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/koncept_test" || url.username !== "koncept_test" || url.search || url.hash) throw new Error("Isolated local database required");
    const a = new PostgresStore(url.toString());
    const b = new PostgresStore(url.toString());
    try { await a.init(); await b.init(); await checkRetry(a, b); }
    finally { await Promise.all([a.close(), b.close()]); }
  }, 30_000);
});
