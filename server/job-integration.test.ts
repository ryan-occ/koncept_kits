import express from "express";
import request from "supertest";
import { expect, it } from "vitest";
import { AiError, mockImage, type AiProvider } from "./ai";
import { MemoryStore, PostgresStore, type Store } from "./store";
import { Studio } from "./studio";
import { apiRouter } from "./routes";
import { defaultConfig } from "../shared/defaults";

async function lifecycle(first: Store, second: Store) {
  const calls: string[] = [];
  let failRender = true;
  const ai: AiProvider = {
    mode: "mock",
    async image(req) {
      calls.push(req.mockLabel ?? "");
      if (req.kind === "render" && failRender && req.mockLabel?.endsWith("FRONT-THREE-QUARTER")) {
        throw new AiError("Synthetic uncertain render outcome", 502, "AI_UNCERTAIN");
      }
      return { ...mockImage(req.mockLabel ?? "synthetic", req.kind), inputTokens: 0, outputTokens: 0 };
    },
    async json() { return { value: {}, inputTokens: 0, outputTokens: 0 }; },
  };
  const writer = new Studio(first, ai, { dailyImageLimit: 100000 });
  const reader = new Studio(second, ai, { dailyImageLimit: 100000 });
  const app = express().use("/api", apiRouter(reader));
  const build = await writer.createBuild("Synthetic integrated lifecycle", defaultConfig());
  const id = build.id;
  try {
    await writer.generateDrawings(id);
    await writer.waitForJob(id);
    expect((await reader.getBuild(id)).job).toMatchObject({ done: true, pending: [], failed: [] });
    const originalSet = (await first.getDrawingSet(id))!;
    await reader.approve(id);
    await writer.render(id, ["side-profile", "front-three-quarter"]);
    await writer.waitForJob(id);
    const before = (await request(app).get(`/api/builds/${id}`)).body;
    expect(before.job).toMatchObject({ kind: "renders", done: true, pending: [], failed: [{ item: "front-three-quarter", code: "AI_UNCERTAIN" }] });
    const side = before.renders.find((r: { angle: string }) => r.angle === "side-profile");
    expect(side?.current).toBe(true);
    const count = calls.length;
    const payload = { retryId: before.job.retry.id, startedAt: before.job.startedAt, items: ["front-three-quarter"], confirm: true };
    expect((await request(app).post(`/api/builds/${id}/jobs/retry`).send({ ...payload, confirm: false })).status).toBe(400);
    expect(calls.length).toBe(count);
    failRender = false;
    expect((await request(app).post(`/api/builds/${id}/jobs/retry`).send(payload)).status).toBe(202);
    await reader.waitForJob(id);
    const after = (await writer.getBuild(id));
    expect(after.job).toMatchObject({ done: true, pending: [], failed: [], retry: { counts: { "front-three-quarter": 1 } } });
    expect(after.renders.find(r => r.angle === "side-profile")).toEqual(side);
    expect(after.renders.find(r => r.angle === "front-three-quarter")?.current).toBe(true);
    expect((await second.getDrawingSet(id))?.id).toBe(originalSet.id);
    expect(calls.length).toBe(count + 1);
    expect((await request(app).post(`/api/builds/${id}/jobs/retry`).send(payload)).status).toBe(409);
    expect(calls.length).toBe(count + 1);
    const zip = await request(app).get(`/api/builds/${id}/export`);
    expect(zip.status).toBe(200);
    expect(zip.headers["content-type"]).toMatch(/zip/);
  } finally {
    await Promise.all([writer.waitForJob(id), reader.waitForJob(id)]);
    await first.deleteBuild(id);
  }
}

it("integrates drawing approval, failed render, explicit retry and export in memory", async () => {
  const store = new MemoryStore();
  await lifecycle(store, store);
});
it.skipIf(!process.env.KONCEPT_TEST_DATABASE_URL)("integrates the full lifecycle across PostgreSQL connections", async () => {
  const url = new URL(process.env.KONCEPT_TEST_DATABASE_URL!);
  if (url.protocol !== "postgresql:" || !["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/koncept_test" || url.username !== "koncept_test" || url.search || url.hash) throw new Error("Isolated local test database required");
  const a = new PostgresStore(url.toString());
  const b = new PostgresStore(url.toString());
  try { await Promise.all([a.init(), b.init()]); await lifecycle(a, b); }
  finally { await Promise.all([a.close(), b.close()]); }
}, 30000);
