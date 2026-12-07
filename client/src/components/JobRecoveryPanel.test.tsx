// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { BuildDto } from "../../../shared/types";
import { JobRecoveryPanel } from "./JobRecoveryPanel";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("requires explicit confirmation and excludes exhausted items", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const retry = vi.fn().mockResolvedValue(true);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const build = {
    id: 1, configSignature: "test",
    drawingSet: { id: 2, configSignature: "test", stale: false, status: "draft", approvedAt: null },
    job: { kind: "drawings", done: true, pending: [], startedAt: "2026-01-01T00:00:00.000Z",
      failed: [{ item: "front", error: "Outcome uncertain" }, { item: "rear", error: "Failed" }],
      retry: { id: "test", setId: 2, signature: "test", approval: null, counts: { rear: 2 } } },
  } as unknown as BuildDto;
  try {
    act(() => root.render(<JobRecoveryPanel build={build} disabled={false} onRetry={retry} />));
    const checks = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checks[1].disabled).toBe(true);
    expect(container.textContent).toContain("Interrupted / uncertain");
    expect(container.textContent).toContain("0 explicit retries remaining");
    act(() => checks[0].click());
    await act(async () => { container.querySelector("button")!.click(); });
    expect(retry).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await act(async () => { container.querySelector("button")!.click(); });
    expect(retry).toHaveBeenCalledExactlyOnceWith(["front"]);
    act(() => root.render(<JobRecoveryPanel build={build} disabled={true} onRetry={retry} />));
    expect(container.querySelector("button")!.disabled).toBe(true);
  } finally {
    act(() => root.unmount());
    container.remove();
    confirm.mockRestore();
  }
});
