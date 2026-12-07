import type { AiDashboard, AiControl } from "../../shared/ai-control";
import type {
  BuildConfig, BuildDto, BuildSummaryDto, DrawingKey, FavoriteVehicle, FavoriteVehicleBackup,
  FavoriteVehicleImportResult, PaintLibraryDto, RenderAngle, UsageDto,
} from "../../shared/types";
import type { VehicleCatalogDto, VehiclePhotoView, VehicleProfileDto, VehicleProfileEdit, VehicleRef } from "../../shared/vehicles";

export interface AccessStatus {
  enabled: boolean;
  authenticated: boolean;
}

export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code: string, readonly details?: string[]) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown, quoteId?: string, control = false): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(quoteId ? { "X-Cost-Quote": quoteId } : {}), ...(control ? { "X-AI-Control": "confirmed" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiRequestError("Can't reach the server. Check that it is running.", 0, "NETWORK");
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null) as { error?: string; code?: string; details?: string[] } | null;
  if (!res.ok) throw new ApiRequestError(data?.error ?? `Request failed (${res.status}).`, res.status, data?.code ?? "HTTP", data?.details);
  return data as T;
}

interface CostEstimate {
  id: string; mode: "live" | "mock"; totalMicros: number; expiresAt: string;
  remainingDailyMicros: number | null; remainingMonthlyMicros: number | null;
  items: { operation: string; count: number; ceilingMicros: number; model: string; endpoints: string[] }[];
}
const dollars = (micros: number | null) => micros === null ? "Not applicable" : "$" + (micros / 1_000_000).toFixed(6);
async function confirmCost(url: string, action: string, payload: unknown): Promise<string> {
  const q = await request<CostEstimate>("POST", url, { action, payload });
  const lines = q.items.map(i => i.count + " × " + i.operation + " (" + i.model + "): up to " + dollars(i.count * i.ceilingMicros));
  const message = [q.mode === "mock" ? "Mock mode — no paid AI requests." : "Confirm estimated maximum exposure (not an actual provider bill).",
    ...lines, "Total: " + dollars(q.totalMicros), "Remaining daily allowance: " + dollars(q.remainingDailyMicros),
    "Remaining monthly allowance: " + dollars(q.remainingMonthlyMicros), "Expires: " + new Date(q.expiresAt).toLocaleTimeString(),
    "Actual requests remain subject to budget admission. Continue?"].join("\n");
  if (!window.confirm(message)) throw new ApiRequestError("Generation cancelled.", 0, "COST_CANCELLED");
  return q.id;
}
async function confirmedBuild<T>(id: number, action: string, path: string, payload: unknown = {}) {
  const q = await confirmCost(`/api/builds/${id}/cost-estimate`, action, payload);
  return request<T>("POST", path, payload, q);
}
async function confirmedVehicle<T>(action: string, path: string, payload: unknown, body?: unknown) {
  const q = await confirmCost("/api/vehicles/cost-estimate", action, payload);
  return request<T>("POST", path, body, q);
}
export const api = {
  accessStatus: () => request<AccessStatus>("GET", "/api/auth/status"),
  login: (code: string) => request<AccessStatus>("POST", "/api/auth/login", { code }),
  aiDashboard: () => request<AiDashboard>("GET", "/api/usage/dashboard"),
  changeAiControl: (suspended: boolean, expectedRevision: number, reason: string) => request<AiControl>("POST", "/api/usage/control", { suspended, expectedRevision, reason, confirm: true }, undefined, true),
  usage: () => request<UsageDto>("GET", "/api/usage"),
  paintLibrary: (refresh = false) => request<PaintLibraryDto>("GET", `/api/paint-library${refresh ? "?refresh=1" : ""}`),
  listBuilds: () => request<BuildSummaryDto[]>("GET", "/api/builds"),
  listFavoriteGroups: () => request<string[]>("GET", "/api/favorite-groups"),
  createFavoriteGroup: (name: string) => request<string>("POST", "/api/favorite-groups", { name }),
  listFavoriteVehicles: () => request<FavoriteVehicle[]>("GET", "/api/favorites"),
  exportFavoriteBackup: () => request<FavoriteVehicleBackup>("GET", "/api/favorites/export"),
  importFavoriteBackup: (backup: unknown) => request<FavoriteVehicleImportResult>("POST", "/api/favorites/import", backup),
  saveFavoriteVehicle: (favorite: FavoriteVehicle) => request<FavoriteVehicle>("PUT", "/api/favorites", favorite),
  deleteFavoriteVehicle: (favorite: FavoriteVehicle) => request<void>("DELETE", "/api/favorites", favorite),
  getBuild: (id: number) => request<BuildDto>("GET", `/api/builds/${id}`),
  createBuild: (name: string, config: BuildConfig) => request<BuildDto>("POST", "/api/builds", { name, config }),
  updateBuild: (id: number, patch: { name?: string; config?: BuildConfig }) => request<BuildDto>("PATCH", `/api/builds/${id}`, patch),
  deleteBuild: (id: number) => request<void>("DELETE", `/api/builds/${id}`),
  duplicateBuild: (id: number) => request<BuildDto>("POST", `/api/builds/${id}/duplicate`),
  generateDrawings: (id: number) => confirmedBuild<BuildDto>(id, "drawings", `/api/builds/${id}/drawings`),
  redraw: (id: number, views: DrawingKey[], notes: string) => confirmedBuild<BuildDto>(id, "redraw", `/api/builds/${id}/drawings/redraw`, { views, notes }),
  approve: (id: number) => request<BuildDto>("POST", `/api/builds/${id}/drawings/approve`),
  reopen: (id: number) => request<BuildDto>("POST", `/api/builds/${id}/drawings/reopen`),
  retryJob: (id: number, retryId: string, startedAt: string, items: string[]) => confirmedBuild<BuildDto>(id, "retry", `/api/builds/${id}/jobs/retry`, { retryId, startedAt, items, confirm: true }),
  render: (id: number, angles: RenderAngle[]) => confirmedBuild<BuildDto>(id, "renders", `/api/builds/${id}/renders`, { angles }),
  vehicleCatalog: () => request<VehicleCatalogDto>("GET", "/api/vehicles/catalog"),
  addVehicle: (car: VehicleRef) => confirmedVehicle<{ car: VehicleRef; profile: VehicleProfileDto }>("catalog", "/api/vehicles/catalog", car, car),
  checkNewModels: () => request<VehicleCatalogDto>("POST", "/api/vehicles/sync"),
  vehicleProfile: (car: VehicleRef) =>
    request<VehicleProfileDto | null>("GET", `/api/vehicles/profile?${new URLSearchParams({ make: car.make, model: car.model, year: String(car.year) })}`),
  researchVehicle: (car: VehicleRef) => confirmedVehicle<VehicleProfileDto>("research", "/api/vehicles/research", car, car),
  refreshVehicleProfile: (id: number) => confirmedVehicle<VehicleProfileDto>("refresh", `/api/vehicles/profiles/${id}/refresh`, id),
  editVehicleProfile: (id: number, edit: VehicleProfileEdit) => request<VehicleProfileDto>("PUT", `/api/vehicles/profiles/${id}`, edit),
  verifyVehicleProfile: (id: number) => request<VehicleProfileDto>("POST", `/api/vehicles/profiles/${id}/verify`),
  deleteVehicleProfile: (id: number) => request<void>("DELETE", `/api/vehicles/profiles/${id}`),
  deleteVehiclePhoto: (id: number) => request<void>("DELETE", `/api/vehicles/photos/${id}`),
  async addVehiclePhoto(id: number, view: VehiclePhotoView, file: File): Promise<VehicleProfileDto> {
    let res: Response;
    try {
      res = await fetch(`/api/vehicles/profiles/${id}/photos?view=${view}`, { method: "POST", headers: { "Content-Type": file.type }, body: file });
    } catch {
      throw new ApiRequestError("Can't reach the server. Check that it is running.", 0, "NETWORK");
    }
    const data = await res.json().catch(() => null) as (VehicleProfileDto & { error?: string; code?: string }) | null;
    if (!res.ok) throw new ApiRequestError(data?.error ?? `Upload failed (${res.status}).`, res.status, data?.code ?? "HTTP");
    return data!;
  },
  /** Fetches the ZIP so errors (e.g. not approved) can be shown instead of downloading a JSON file. */
  async exportZip(id: number): Promise<{ blob: Blob; filename: string }> {
    const quoteId = await confirmCost(`/api/builds/${id}/cost-estimate`, "export", {});
    const res = await fetch(`/api/builds/${id}/export`, { headers: { "X-Cost-Quote": quoteId } });
    if (!res.ok) {
      const data = await res.json().catch(() => null) as { error?: string; code?: string } | null;
      throw new ApiRequestError(data?.error ?? `Export failed (${res.status}).`, res.status, data?.code ?? "HTTP");
    }
    const match = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "");
    return { blob: await res.blob(), filename: match?.[1] ?? `build-${id}-production.zip` };
  },
};
