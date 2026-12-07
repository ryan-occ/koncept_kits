import { dashboard } from "./ai-dashboard";
import { ConfirmationError, makeCostQuote, withCostConfirmation, type PlannedItem } from "./ai-confirmation";
import { BudgetError } from "./ai-budget";
import { env } from "./env";
import { VehicleRefSchema } from "../shared/schemas";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { AiError } from "./ai";
import { BuildConfigSchema } from "../shared/schemas";
import { shrinkPng } from "./export/images";
import type { PaintLibrary } from "./paint-library";
import { Studio, StudioError } from "./studio";
import type { VehicleLibrary } from "./vehicles/library";
import { vehiclesRouter } from "./vehicles/routes";
import type { VehicleCatalog } from "../shared/vehicles";
import { CAR_DB, getHondaFactoryVariant } from "../shared/catalog";
import {
  DRAWING_VIEWS, favoriteVehicleKey, PART_IDS, RENDER_ANGLES, partKey,
  type DrawingKey, type FavoriteVehicle, type FavoriteVehicleBackup, type PartId,
} from "../shared/types";

const Name = z.string().trim().min(1).max(80);
const CreateBody = z.object({ name: Name, config: BuildConfigSchema }).strict();
const UpdateBody = z.object({ name: Name.optional(), config: BuildConfigSchema.optional() }).strict();
const DRAWING_KEYS = [...DRAWING_VIEWS, ...PART_IDS.map(partKey)] as [DrawingKey, ...DrawingKey[]];
/**
 * Rejects an oversized array before zod validates its items: zod 3 records an issue
 * for every failing item, so a huge array of bad values could exhaust memory
 * (GHSA-mrhx-c7xc-m3w5, fixed only in zod 4).
 */
const boundedArray = <T extends z.ZodType>(item: T, max: number) =>
  z.unknown()
    .refine(value => !Array.isArray(value) || value.length <= max, { message: `At most ${max} items.` })
    .pipe(z.array(item).min(1).max(max));
const RedrawBody = z.object({ views: boundedArray(z.enum(DRAWING_KEYS), DRAWING_KEYS.length), notes: z.string().trim().min(1).max(1500) }).strict();
const RetryBody = z.object({ retryId: z.string().uuid(), startedAt: z.iso.datetime(), items: boundedArray(z.string().min(1).max(64), DRAWING_KEYS.length), confirm: z.literal(true) }).strict();
const RenderBody = z.object({ angles: boundedArray(z.enum(RENDER_ANGLES), RENDER_ANGLES.length) }).strict();
/** Favourites may name any car in the catalog, including cars the vehicle library has added. */
const favoriteVehicleBody = (catalog: VehicleCatalog) => z.object({
  make: z.string().trim().min(1).max(60),
  model: z.string().trim().min(1).max(80),
  year: z.number().int().min(1900).max(2100),
  trim: z.string().trim().min(1).max(40).optional(),
  groupName: z.string().trim().min(1).max(40).optional(),
}).strict().superRefine((favorite, ctx) => {
  if (!catalog[favorite.make]?.[favorite.model]?.includes(favorite.year)) {
    ctx.addIssue({ code: "custom", path: ["year"], message: "Choose a model year from the vehicle catalog." });
  }
  if (favorite.trim && !getHondaFactoryVariant(favorite.make, favorite.model, favorite.year, favorite.trim)) {
    ctx.addIssue({ code: "custom", path: ["trim"], message: "This factory variant is not available for the selected vehicle and year." });
  }
});
const FavoriteGroupBody = z.object({ name: z.string().trim().min(1).max(40) }).strict();
const FavoriteGroupName = z.string().trim().min(1).max(40);
const FavoriteBackupMetadata = z.object({
  format: z.literal("vanguard-draft-favorites"),
  version: z.literal(1),
  exportedAt: z.iso.datetime(),
});

const favoriteVehicle = (input: unknown, catalog: VehicleCatalog): FavoriteVehicle => favoriteVehicleBody(catalog).parse(input);

class FavoriteBackupValidationError extends Error {
  constructor(readonly details: string[]) {
    super("The favorites file has invalid entries. Nothing was imported.");
  }
}

function validateFavoriteBackup(input: unknown, catalog: VehicleCatalog): Omit<FavoriteVehicleBackup, "exportedAt"> {
  const details: string[] = [];
  const FavoriteVehicleBody = favoriteVehicleBody(catalog);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new FavoriteBackupValidationError(["backup: Expected a JSON object."]);
  }
  const rawBackup = input as Record<string, unknown>;
  const allowedKeys = new Set(["format", "version", "exportedAt", "groups", "favorites"]);
  for (const key of Object.keys(rawBackup)) {
    if (!allowedKeys.has(key)) details.push(`${key}: is not a recognized backup field.`);
  }
  const metadata = FavoriteBackupMetadata.safeParse(rawBackup);
  if (!metadata.success) {
    details.push(...metadata.error.issues.map(issue =>
      `${issue.path.length ? issue.path.join(".") : "backup"}: ${issue.message}`,
    ));
  }

  const rawGroups = rawBackup.groups;
  if (!Array.isArray(rawGroups)) details.push("groups: Expected an array of group names.");
  else if (rawGroups.length === 0) details.push("groups: Include at least one group.");
  else if (rawGroups.length > 1000) details.push("groups: Backups may contain at most 1,000 groups.");

  const rawFavorites = rawBackup.favorites;
  if (!Array.isArray(rawFavorites)) details.push("favorites: Expected an array of vehicles.");
  else if (rawFavorites.length > 10_000) details.push("favorites: Backups may contain at most 10,000 vehicles.");

  const groupsByKey = new Map<string, string>();
  if (Array.isArray(rawGroups)) {
    rawGroups.forEach((entry, index) => {
      const parsed = FavoriteGroupName.safeParse(entry);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) details.push(`groups[${index}]: ${issue.message}`);
        return;
      }
      const key = parsed.data.toLocaleLowerCase();
      if (groupsByKey.has(key)) {
        details.push(`groups[${index}]: duplicates "${groupsByKey.get(key)}" (group names must be unique).`);
      } else {
        groupsByKey.set(key, parsed.data);
      }
    });
  }

  const favorites: FavoriteVehicle[] = [];
  const vehicleIndexes = new Map<string, number>();
  if (Array.isArray(rawFavorites)) {
    rawFavorites.forEach((entry, index) => {
      const parsed = FavoriteVehicleBody.safeParse(entry);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const fieldPath = issue.path.length ? `.${issue.path.join(".")}` : "";
          details.push(`favorites[${index}]${fieldPath}: ${issue.message}`);
        }
        return;
      }

      const key = favoriteVehicleKey(parsed.data);
      const duplicateIndex = vehicleIndexes.get(key);
      if (duplicateIndex !== undefined) {
        details.push(`favorites[${index}]: duplicates the vehicle in favorites[${duplicateIndex}].`);
        return;
      }
      vehicleIndexes.set(key, index);

      const groupKey = (parsed.data.groupName ?? "Favorites").toLocaleLowerCase();
      const groupName = groupsByKey.get(groupKey);
      if (!groupName) {
        details.push(`favorites[${index}].groupName: does not match any group in this backup.`);
        return;
      }
      favorites.push({ ...parsed.data, groupName });
    });
  }

  if (details.length) throw new FavoriteBackupValidationError(details);
  return {
    format: metadata.data!.format,
    version: metadata.data!.version,
    groups: [...groupsByKey.values()],
    favorites,
  };
}

async function favoriteInExistingGroup(studio: Studio, input: unknown, catalog: VehicleCatalog): Promise<FavoriteVehicle> {
  const favorite = favoriteVehicle(input, catalog);
  const groupName = favorite.groupName ?? "Favorites";
  const canonicalName = (await studio.store.listFavoriteGroups())
    .find(name => name.toLocaleLowerCase() === groupName.toLocaleLowerCase());
  if (!canonicalName) throw new StudioError("Create or choose an existing favorite group.", 400, "BAD_FAVORITE_GROUP");
  return { ...favorite, groupName: canonicalName };
}

export type Handler = (req: Request, res: Response) => Promise<unknown>;
export const wrap = (handler: Handler) => (req: Request, res: Response, next: NextFunction) => {
  handler(req, res).catch(next);
};

function id(req: Request): number {
  const value = Number(req.params.id);
  if (!Number.isInteger(value) || value <= 0) throw new StudioError("Invalid id.", 400, "BAD_ID");
  return value;
}

function isBodyParserError(error: unknown, type: string): boolean {
  return typeof error === "object" && error !== null && (error as { type?: unknown }).type === type;
}

/** Width of the small previews the build list shows (enough for sharp display on high-density screens). */
export const THUMBNAIL_WIDTH = 192;
const thumbnails = new Map<string, { data: Buffer; mime: string }>();

/**
 * `?thumb=1` sends a small preview instead of the full image (a full render is about 2 MB).
 * Images never change for a URL, so previews are kept in a small in-memory cache.
 */
function sendImage(req: Request, res: Response, key: string, image: { data: Buffer; mime: string }) {
  let out = image;
  if (req.query.thumb === "1") {
    const cached = thumbnails.get(key);
    out = cached ?? shrinkPng(image, { maxWidth: THUMBNAIL_WIDTH });
    if (!cached) {
      if (thumbnails.size >= 300) thumbnails.delete(thumbnails.keys().next().value!);
      thumbnails.set(key, out);
    }
  }
  // URLs carry a revision or a unique render id, so the bytes never change.
  res.setHeader("Content-Type", out.mime);
  res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
  res.send(out.data);
}

export function apiRouter(studio: Studio, library?: VehicleLibrary, paintLibrary?: PaintLibrary) {
  const router = express.Router();
  const catalog = async (): Promise<VehicleCatalog> => (library ? (await library.catalog()).catalog : CAR_DB);
  // A full favourites backup (up to 10,000 vehicles) is around 1-2 MB; every other body is small.
  router.use("/favorites/import", express.json({ limit: "4mb" }));
  router.use(express.json({ limit: "256kb" }));

  router.get("/healthz", (_req, res) => { res.json({ ok: true }); });
  router.get("/usage", wrap(async (_req, res) => res.json(await studio.usage())));
  router.get("/usage/dashboard", wrap(async (_req,res) => {
    res.setHeader("Cache-Control","no-store");
    res.json(await dashboard(studio.store,studio.ai.mode));
  }));
  router.post("/usage/control", wrap(async (req,res) => {
    const body = z.object({ suspended:z.boolean(), expectedRevision:z.number().int().nonnegative().max(2147483646), reason:z.string().trim().min(1).max(300), confirm:z.literal(true) }).strict().parse(req.body);
    if (!req.is("application/json") || req.get("X-AI-Control") !== "confirmed") throw new StudioError("Explicit emergency control confirmation required.",403,"CONTROL_CONFIRM_REQUIRED");
    res.setHeader("Cache-Control","no-store");
    res.json(await studio.store.changeAiControl(body.suspended,body.expectedRevision,body.reason));
  }));
  router.get("/usage/accounting", wrap(async (_req, res) => res.json(await studio.usageAccounting())));
  router.get("/usage/budget", wrap(async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ policy: await studio.store.getBudgetPolicy(), currency: "USD", unit: "microdollars", enforcement: "atomic_reservation" });
  }));
  router.get("/paint-library", wrap(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(paintLibrary
      ? await paintLibrary.list({ refresh: req.query.refresh === "1" })
      : { status: "not-configured", paints: [] });
  }));
  router.get("/favorite-groups", wrap(async (_req, res) => res.json(await studio.store.listFavoriteGroups())));
  router.post("/favorite-groups", wrap(async (req, res) =>
    res.status(201).json(await studio.store.createFavoriteGroup(FavoriteGroupBody.parse(req.body).name)),
  ));
  router.get("/favorites/export", wrap(async (_req, res) => {
    const backup: FavoriteVehicleBackup = {
      format: "vanguard-draft-favorites",
      version: 1,
      exportedAt: new Date().toISOString(),
      groups: await studio.store.listFavoriteGroups(),
      favorites: await studio.store.listFavoriteVehicles(),
    };
    res.json(backup);
  }));
  router.post("/favorites/import", wrap(async (req, res) => {
    const backup = validateFavoriteBackup(req.body, await catalog());
    const result = await studio.store.importFavoriteBundle(backup.groups, backup.favorites);
    res.json(result);
  }));
  router.get("/favorites", wrap(async (_req, res) => res.json(await studio.store.listFavoriteVehicles())));
  router.put("/favorites", wrap(async (req, res) =>
    res.status(201).json(await studio.store.saveFavoriteVehicle(await favoriteInExistingGroup(studio, req.body, await catalog()))),
  ));
  router.delete("/favorites", wrap(async (req, res) => {
    await studio.store.deleteFavoriteVehicle(await favoriteInExistingGroup(studio, req.body, await catalog()));
    res.status(204).end();
  }));

  router.get("/builds", wrap(async (_req, res) => res.json(await studio.listBuilds())));
  router.post("/builds", wrap(async (req, res) => {
    const body = CreateBody.parse(req.body);
    res.status(201).json(await studio.createBuild(body.name, body.config));
  }));
  router.post("/builds/:id/duplicate", wrap(async (req, res) => res.status(201).json(await studio.duplicateBuild(id(req)))));
  router.get("/builds/:id", wrap(async (req, res) => res.json(await studio.getBuild(id(req)))));
  router.patch("/builds/:id", wrap(async (req, res) => res.json(await studio.updateBuild(id(req), UpdateBody.parse(req.body)))));
  router.delete("/builds/:id", wrap(async (req, res) => {
    await studio.deleteBuild(id(req));
    res.status(204).end();
  }));

  const quoteId = (req: Request) => z.string().uuid().optional().parse(req.get("X-Cost-Quote"));
  router.post("/builds/:id/cost-estimate", wrap(async (req, res) => {
    const body = z.object({ action: z.enum(["drawings","redraw","retry","renders","export"]), payload: z.unknown() }).strict().parse(req.body);
    const payload = body.action === "redraw" ? RedrawBody.parse(body.payload) : body.action === "retry" ? RetryBody.parse(body.payload) : body.action === "renders" ? RenderBody.parse(body.payload) : z.object({}).strict().parse(body.payload);
    res.setHeader("Cache-Control", "no-store");
    res.json(await studio.estimateCost(id(req), body.action, payload));
  }));
  router.post("/builds/:id/drawings", wrap(async (req, res) => res.status(202).json(await studio.generateDrawings(id(req), quoteId(req)))));
  router.post("/builds/:id/drawings/redraw", wrap(async (req, res) => {
    const body = RedrawBody.parse(req.body);
    res.status(202).json(await studio.redraw(id(req), body.views, body.notes, quoteId(req)));
  }));
  router.post("/builds/:id/jobs/retry", wrap(async (req, res) => {
    const body = RetryBody.parse(req.body);
    res.status(202).json(await studio.retryFailed(id(req), body.retryId, body.startedAt, body.items, body.confirm, quoteId(req)));
  }));
  router.post("/builds/:id/drawings/approve", wrap(async (req, res) => res.json(await studio.approve(id(req)))));
  router.post("/builds/:id/drawings/reopen", wrap(async (req, res) => res.json(await studio.reopen(id(req)))));
  router.get("/builds/:id/drawings/:view", wrap(async (req, res) => {
    const view = req.params.view as DrawingKey;
    if (!DRAWING_KEYS.includes(view)) throw new StudioError("Unknown view.", 404, "NOT_FOUND");
    const set = await studio.store.getDrawingSet(id(req));
    const drawing = set ? await studio.store.getDrawing(set.id, view) : null;
    if (!drawing) throw new StudioError("Drawing not found.", 404, "NOT_FOUND");
    sendImage(req, res, `drawing:${set!.id}:${view}:${drawing.revision}`, drawing);
  }));

  router.get("/builds/:id/parts/:partId/sheet.svg", wrap(async (req, res) => {
    const partId = req.params.partId as PartId;
    if (!PART_IDS.includes(partId)) throw new StudioError("Unknown part.", 404, "NOT_FOUND");
    const svg = await studio.partSheet(id(req), partId);
    res.setHeader("Content-Type", "image/svg+xml");
    // The URL carries the drawing revision and dimensions, so the content for a URL never changes.
    res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
    res.send(svg);
  }));

  router.post("/builds/:id/renders", wrap(async (req, res) => {
    const body = RenderBody.parse(req.body);
    res.status(202).json(await studio.render(id(req), body.angles, quoteId(req)));
  }));
  router.get("/renders/:id", wrap(async (req, res) => {
    const render = await studio.store.getRender(id(req));
    if (!render) throw new StudioError("Render not found.", 404, "NOT_FOUND");
    sendImage(req, res, `render:${render.id}`, render);
  }));

  router.get("/builds/:id/export", wrap(async (req, res) => {
    const { filename, zip } = await studio.exportBuild(id(req), quoteId(req));
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(zip);
  }));

  if (library) {
    const researchPlan: PlannedItem[] = [{ operation: "research", model: env.textModel, endpoints: ["responses"], count: 1 }, { operation: "research", model: env.textModel, endpoints: ["chat.completions"], count: 1 }];
    const vehicleScope = async (action: string, payload: unknown) => {
      if (action === "refresh") {
        const profile = await library.store.getProfile(z.number().int().positive().parse(payload));
        if (!profile) throw new StudioError("Vehicle profile not found.", 404, "NOT_FOUND");
        return { action, profile: { ...profile, checkedAt: profile.checkedAt?.toISOString() ?? null } };
      }
      return { action, car: VehicleRefSchema.parse(payload) };
    };
    router.post("/vehicles/cost-estimate", wrap(async (req, res) => {
      const body = z.object({ action: z.enum(["research","refresh","catalog"]), payload: z.unknown() }).strict().parse(req.body);
      res.setHeader("Cache-Control", "no-store");
      res.json(await makeCostQuote(studio.store, studio.ai.mode, await vehicleScope(body.action, body.payload), researchPlan));
    }));
    router.use("/vehicles", vehiclesRouter(library, async (action, payload, req, work) => withCostConfirmation(studio.store, studio.ai.mode, quoteId(req), await vehicleScope(action, payload), work)));
  }

  router.use((_req, res) => { res.status(404).json({ error: "Not found.", code: "NOT_FOUND" }); });
  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: error.issues.map(i => `${i.path.join(".") || "body"}: ${i.message}`).join("; "), code: "INVALID" });
    } else if (error instanceof FavoriteBackupValidationError) {
      res.status(400).json({ error: error.message, code: "INVALID_FAVORITE_BACKUP", details: error.details });
    } else if (isBodyParserError(error, "entity.too.large")) {
      res.status(413).json({ error: "That upload is too large.", code: "TOO_LARGE" });
    } else if (isBodyParserError(error, "entity.parse.failed")) {
      res.status(400).json({ error: "The request body is not valid JSON.", code: "INVALID_JSON" });
    } else if (error instanceof StudioError || error instanceof AiError || error instanceof ConfirmationError || error instanceof BudgetError) {
      res.status(error.status).json({ error: error.message, code: error.code });
    } else {
      console.error("[api] unexpected error", error);
      res.status(500).json({ error: "Something went wrong on the server.", code: "INTERNAL" });
    }
  });
  return router;
}
