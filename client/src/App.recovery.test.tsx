// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { api } from "./api";
import { defaultConfig } from "../../shared/defaults";
import type { BuildDto } from "../../shared/types";

vi.mock("./api", () => ({
  ApiRequestError: class extends Error {},
  api: {
    listBuilds: vi.fn(), usage: vi.fn(), vehicleCatalog: vi.fn(),
    listFavoriteVehicles: vi.fn(), listFavoriteGroups: vi.fn(), getBuild: vi.fn(),
    generateDrawings: vi.fn(), retryJob: vi.fn(), redraw: vi.fn(), render: vi.fn(),
  },
}));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); sessionStorage.clear(); });
const active = {
  id: 2, name: "Restored build", config: defaultConfig(), configSignature: "test",
  drawingSet: null, renders: [], job: { kind: "drawings", pending: ["side"], failed: [], done: false, startedAt: "2026-01-01T00:00:00.000Z" },
} as unknown as BuildDto;

it("restores selected build after remount, never overlaps polling, and reconnects without POST", async () => {
  vi.useFakeTimers();
  sessionStorage.setItem("koncept-selected-build", "2");
  vi.mocked(api.listBuilds).mockResolvedValue([
    { id: 1, name: "Recent build", updatedAt: "", stage: "configure", thumbnailUrl: null },
    { id: 2, name: "Restored build", updatedAt: "", stage: "drawings", thumbnailUrl: null },
  ]);
  vi.mocked(api.usage).mockResolvedValue({ aiMode: "mock", imagesToday: 0, dailyImageLimit: 100, drawingQuality: "high", renderQuality: "high", storage: "memory" });
  vi.mocked(api.vehicleCatalog).mockResolvedValue(null as never);
  vi.mocked(api.listFavoriteVehicles).mockResolvedValue([]);
  vi.mocked(api.listFavoriteGroups).mockResolvedValue([]);
  let rejectPoll!: (reason: Error) => void;
  vi.mocked(api.getBuild).mockResolvedValueOnce(active).mockImplementationOnce(() => new Promise((_, reject) => { rejectPoll = reject; }));
  const done = { ...active, job: { ...active.job!, done: true, pending: [], failed: [{ item: "side", error: "Interrupted; outcome uncertain" }] } };
  vi.mocked(api.getBuild).mockResolvedValue(done);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => { root.render(<App />); });
    expect(api.getBuild).toHaveBeenCalledExactlyOnceWith(2);
    expect(node.querySelector<HTMLInputElement>('[aria-label="Build name"]')?.value).toBe("Restored build");
    expect(node.textContent).toContain("Generation is running on the server");
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(api.getBuild).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(api.getBuild).toHaveBeenCalledTimes(2);
    await act(async () => { rejectPoll(new Error("offline")); });
    expect(node.textContent).toContain("Connection lost");
    expect(node.querySelector<HTMLInputElement>('[aria-label="Build name"]')?.disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(api.getBuild).toHaveBeenCalledTimes(3);
    expect(node.textContent).not.toContain("Connection lost");
    expect(node.textContent).toContain("Interrupted / uncertain");
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(api.getBuild).toHaveBeenCalledTimes(3);
    for (const fn of [api.generateDrawings, api.retryJob, api.redraw, api.render]) expect(fn).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});
