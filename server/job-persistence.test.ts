import { describe, expect, it } from "vitest";
import { MemoryStore, PostgresStore, type Store } from "./store";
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
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const ai: AiProvider = {
    mode: "mock",
    async image(req) {
      await barrier;
      return { ...mockImage("synthetic", req.kind), inputTokens: 0, outputTokens: 0 };
    },
    async json() { return { value: {}, inputTokens: 0, outputTokens: 0 }; },
  };
  const studio = new Studio(writer, ai, { dailyImageLimit: 1000 });
  const observer = new Studio(reader, ai, { dailyImageLimit: 1000 });
  try {
    await studio.generateDrawings(build.id);
    const running = (await observer.getBuild(build.id)).job;
    expect(running).toMatchObject({ kind: "drawings", done: false, failed: [] });
    expect(running?.pending.length).toBeGreaterThan(0);
    await expect(observer.updateBuild(build.id, { name: "blocked" })).rejects.toMatchObject({ code: "JOB_RUNNING" });
    release();
    await studio.waitForJob(build.id);
    expect((await observer.getBuild(build.id)).job).toEqual({
      kind: "drawings", done: true, pending: [], failed: [], startedAt: running?.startedAt,
    });
    expect((await reader.getBuild(build.id))?.name).toBe("Synthetic persistence test");
  } finally {
    release();
    await studio.waitForJob(build.id);
    await writer.deleteBuild(build.id);
  }
  expect(await reader.getJob(build.id)).toBeNull();
}

describe("generation snapshots", () => {
  it("persists lifecycle outside a Studio instance in memory", async () => {
    const store = new MemoryStore();
    await verifyLifecycle(store, store);
  });
  it("stores independent snapshots rather than mutable job references", async () => {
    const store = new MemoryStore();
    const build = await store.createBuild("Snapshot", defaultConfig());
    const job: JobDto = { kind: "drawings", pending: ["side"], failed: [], startedAt: new Date().toISOString(), done: false };
    await store.saveJob(build.id, job);
    job.pending.length = 0;
    const read = (await store.getJob(build.id))!;
    expect(read.pending).toEqual(["side"]);
    read.pending.length = 0;
    expect((await store.getJob(build.id))?.pending).toEqual(["side"]);
  });
  it.skipIf(!testUrl)("persists across independent PostgreSQL connections and preserves existing build data", async () => {
    const url = isolatedUrl(testUrl!);
    const writer = new PostgresStore(url);
    const reader = new PostgresStore(url);
    try {
      await writer.init();
      await reader.init();
      await verifyLifecycle(writer, reader);
    } finally {
      await Promise.all([writer.close(), reader.close()]);
    }
  }, 30_000);
});
