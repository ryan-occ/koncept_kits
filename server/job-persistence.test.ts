import { describe, expect, it } from "vitest";
import { INTERRUPTED_MESSAGE, MemoryStore, PostgresStore, type Store } from "./store";
import { Studio } from "./studio";
import { mockImage, type AiProvider } from "./ai";
import { defaultConfig } from "../shared/defaults";
import type { JobDto } from "../shared/types";

const testUrl = process.env.KONCEPT_TEST_DATABASE_URL;
function isolatedUrl(raw: string) {
  const url = new URL(raw);
  if (url.protocol !== "postgresql:" || !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.pathname !== "/koncept_test" || url.username !== "koncept_test" || url.search || url.hash) {
    throw new Error("Persistence tests require the dedicated local koncept_test database.");
  }
  return raw;
}

async function verifyLifecycle(writer: Store, reader: Store) {
  const build = await writer.createBuild("Synthetic persistence test", defaultConfig());
  let imageCalls = 0;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const ai: AiProvider = {
    mode: "mock",
    async image(req) {
      imageCalls++;
      await barrier;
      return { ...mockImage("synthetic", req.kind), inputTokens: 0, outputTokens: 0 };
    },
    async json() { return { value: {}, inputTokens: 0, outputTokens: 0 }; },
  };
  const studio = new Studio(writer, ai, { dailyImageLimit: 1000 });
  const observer = new Studio(reader, ai, { dailyImageLimit: 1000 });
  try {
    const contenders = await Promise.allSettled([studio.generateDrawings(build.id), observer.generateDrawings(build.id)]);
    expect(contenders.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(contenders.filter(r => r.status === "rejected")).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: "JOB_RUNNING" }) }),
    ]);
    const running = (await observer.getBuild(build.id)).job;
    expect(running).toMatchObject({ kind: "drawings", done: false, failed: [] });
    expect(running?.pending.length).toBeGreaterThan(0);
    await expect(observer.updateBuild(build.id, { name: "blocked" })).rejects.toMatchObject({ code: "JOB_RUNNING" });
    release();
    await Promise.all([studio.waitForJob(build.id), observer.waitForJob(build.id)]);
    expect((await observer.getBuild(build.id)).job).toMatchObject({
      kind: "drawings", done: true, pending: [], failed: [], startedAt: running?.startedAt,
    });
    expect(imageCalls).toBe(running!.pending.length);
    expect((await reader.getBuild(build.id))?.name).toBe("Synthetic persistence test");
  } finally {
    release();
    await Promise.all([studio.waitForJob(build.id), observer.waitForJob(build.id)]);
    await writer.deleteBuild(build.id);
  }
  expect(await reader.getJob(build.id)).toBeNull();
}

async function verifyFencing(first: Store, second: Store) {
  const build = await first.createBuild("Synthetic ownership test", defaultConfig());
  const job: JobDto = { kind: "drawings", pending: ["side"], failed: [], startedAt: new Date().toISOString(), done: false };
  try {
    const results = await Promise.all([first.claimJob(build.id, "owner-a", job), second.claimJob(build.id, "owner-b", job)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const owner = results[0] ? "owner-a" : "owner-b";
    const loser = results[0] ? "owner-b" : "owner-a";
    expect(await second.saveJob(build.id, loser, { ...job, done: true, pending: [] })).toBe(false);
    expect(await first.saveJob(build.id, owner, { ...job, done: true, pending: [] })).toBe(true);
    expect(await second.claimJob(build.id, "next-owner", job)).toBe(true);
    expect(await first.saveJob(build.id, owner, { ...job, done: true, pending: [] })).toBe(false);
    expect(await second.getJob(build.id)).toEqual(job);
  } finally {
    await first.deleteBuild(build.id);
  }
}

async function verifyRecovery(first: Store, second: Store, expire: () => Promise<void>) {
  const build = await first.createBuild("Synthetic recovery test", defaultConfig());
  const job: JobDto = { kind: "redraw", pending: ["front"], failed: [], startedAt: new Date().toISOString(), done: false };
  const original = mockImage("saved output", "drawing");
  try {
    const set = await first.createDrawingSet(build.id, "synthetic");
    expect(await first.claimJob(build.id, "old-owner", job)).toBe(true);
    await first.withOwnedJob(build.id, "old-owner", () => first.putDrawing(set.id, "side", original));
    expect(await first.renewJob(build.id, "old-owner")).toBe(true);
    expect(await second.recoverExpiredJobs(build.id)).toBe(0);
    await expire();
    expect(await first.renewJob(build.id, "old-owner")).toBe(false);
    expect(await first.saveJob(build.id, "old-owner", { ...job, done: true })).toBe(false);
    await expect(first.withOwnedJob(build.id, "old-owner", () => first.putDrawing(set.id, "side", mockImage("stale", "drawing")))).rejects.toThrow("ownership");
    const recovered = await Promise.all([first.recoverExpiredJobs(build.id), second.recoverExpiredJobs(build.id)]);
    expect(recovered.reduce((a,b) => a+b,0)).toBe(1);
    expect(await second.getJob(build.id)).toEqual({ ...job, done: true, pending: [], failed: [{ item: "front", error: INTERRUPTED_MESSAGE }] });
    expect((await second.getDrawing(set.id, "side"))?.data).toEqual(original.data);
    expect(await second.claimJob(build.id, "new-owner", job)).toBe(true);
    await expect(first.withOwnedJob(build.id, "old-owner", () => first.putDrawing(set.id, "side", mockImage("stale", "drawing")))).rejects.toThrow("ownership");
    expect((await second.getDrawing(set.id, "side"))?.data).toEqual(original.data);
  } finally {
    await first.deleteBuild(build.id);
  }
}

async function verifyLateProvider(store: MemoryStore, advance: () => void) {
  const build = await store.createBuild("Synthetic late provider", defaultConfig());
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const ai: AiProvider = {
    mode: "mock",
    async image(req) {
      calls++;
      entered();
      await barrier;
      return { ...mockImage("late", req.kind), inputTokens: 1, outputTokens: 1 };
    },
    async json() { return { value: {}, inputTokens: 0, outputTokens: 0 }; },
  };
  const studio = new Studio(store, ai, { dailyImageLimit: 1000 });
  const observer = new Studio(store, ai, { dailyImageLimit: 1000 });
  try {
    await studio.generateDrawings(build.id);
    await started;
    const set = (await store.getDrawingSet(build.id))!;
    advance();
    expect(await observer.recoverInterruptedJobs()).toBe(1);
    const settled = await observer.getBuild(build.id);
    expect(settled.job?.done).toBe(true);
    release();
    await studio.waitForJob(build.id);
    expect(calls).toBe(1);
    expect(await store.listDrawings(set.id)).toEqual([]);
    expect((await observer.getBuild(build.id)).job).toEqual(settled.job);
    await observer.updateBuild(build.id, { name: "Recovered" });
  } finally {
    release();
    await studio.waitForJob(build.id);
    await store.deleteBuild(build.id);
  }
}

describe("generation snapshots", () => {
  it("persists lifecycle outside a Studio instance in memory", async () => {
    const store = new MemoryStore();
    await verifyLifecycle(store, store);
    await verifyFencing(store, store);
  });
  it("expires, recovers once, and rejects stale output writes in memory", async () => {
    let now = 1000;
    const store = new MemoryStore(100, () => now);
    await verifyRecovery(store, store, async () => { now += 101; });
  });
  it("discards a late provider response without replay", async () => {
    let now = 1000;
    const store = new MemoryStore(100, () => now);
    await verifyLateProvider(store, () => { now += 101; });
  });
  it.skipIf(!testUrl)("recovers expired leases exactly once across PostgreSQL connections", async () => {
    const url = isolatedUrl(testUrl!);
    const first = new PostgresStore(url, 1500);
    const second = new PostgresStore(url, 1500);
    try {
      await first.init();
      await second.init();
      await verifyRecovery(first, second, () => new Promise(resolve => setTimeout(resolve, 1650)));
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  }, 30_000);
  it("stores independent snapshots rather than mutable job references", async () => {
    const store = new MemoryStore();
    const build = await store.createBuild("Snapshot", defaultConfig());
    const job: JobDto = { kind: "drawings", pending: ["side"], failed: [], startedAt: new Date().toISOString(), done: false };
    expect(await store.claimJob(build.id, "snapshot-owner", job)).toBe(true);
    job.pending.length = 0;
    const read = (await store.getJob(build.id))!;
    expect(read.pending).toEqual(["side"]);
    read.pending.length = 0;
    expect((await store.getJob(build.id))?.pending).toEqual(["side"]);
  });
  it.skipIf(!testUrl)("reads an unfinished snapshot after closing and reopening the database connection", async () => {
    const url = isolatedUrl(testUrl!);
    const first = new PostgresStore(url);
    let id: number | undefined;
    const snapshot: JobDto = {
      kind: "redraw", pending: ["front"], failed: [{ item: "side", error: "Synthetic failure" }],
      startedAt: "2026-01-01T00:00:00.000Z", done: false,
    };
    try {
      await first.init();
      id = (await first.createBuild("Synthetic restart test", defaultConfig())).id;
      expect(await first.claimJob(id, "restart-owner", snapshot)).toBe(true);
    } finally {
      await first.close();
    }
    const reopened = new PostgresStore(url);
    try {
      await reopened.init();
      expect(await reopened.getJob(id!)).toEqual(snapshot);
      expect((await reopened.getBuild(id!))?.name).toBe("Synthetic restart test");
    } finally {
      if (id !== undefined) await reopened.deleteBuild(id);
      await reopened.close();
    }
  }, 30_000);
  it.skipIf(!testUrl)("persists across independent PostgreSQL connections and preserves existing build data", async () => {
    const url = isolatedUrl(testUrl!);
    const writer = new PostgresStore(url);
    const reader = new PostgresStore(url);
    try {
      await writer.init();
      await reader.init();
      await verifyLifecycle(writer, reader);
      await verifyFencing(writer, reader);
    } finally {
      await Promise.all([writer.close(), reader.close()]);
    }
  }, 30_000);
});
