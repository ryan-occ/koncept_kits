import { makeCostQuote, withCostConfirmation, type PlannedItem } from "./ai-confirmation";
import { summarizeAttempts } from "./ai-accounting";
/**
 * The drawing-first workflow:
 *
 *   configure ──► drawings (draft) ──redraw w/ notes──► approve ──► renders ──► export
 *                     ▲                                    │
 *                     └──────────── reopen ◄───────────────┘
 *
 * Generation executes in-process; the latest job snapshot is stored with the build.
 * Atomic admission, renewable leases and conservative interruption recovery protect generation.
 */
import { AiError, type AiProvider, type Img } from "./ai";
import { env } from "./env";
import { randomUUID } from "node:crypto";
import { JOB_HEARTBEAT_MS, JobOwnershipLostError, BuildLockBusyError, type Store, type BuildRow, type DrawingSetRow, type PartSpecCache } from "./store";
import type { VehicleLibrary } from "./vehicles/library";
import { configSignature } from "./domain/signature";
import {
  drawingConditioning, drawingPrompt, includedParts, partConditioning, partDrawingPrompt, renderConditioning, renderPrompt,
  RENDER_BASE_VIEW, type FinishReference,
} from "./domain/prompts";
import { estimatePartSpecs, generatePartSpecs, specsKey, type VehicleFacts } from "./domain/part-specs";
import { buildExportZip, slug } from "./export/package";
import { SHEET_LAYOUT_VERSION, buildPartSheetSvg, partDrawingNumber } from "./export/part-sheet";
import {
  DRAWING_VIEWS, DRAWING_VIEW_LABELS, PART_LABELS, PART_SHEET_VIEWS, RENDER_ANGLES, partKey,
  type BuildConfig, type BuildDto, type BuildSummaryDto, type DrawingKey, type DrawingView, type JobDto, type PartId,
  type RenderAngle, type UsageDto,
} from "../shared/types";

export class StudioError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = "StudioError";
  }
}

interface Job extends JobDto {
  buildId: number;
  owner: string;
  halt?: string;
  controller: AbortController;
  heartbeat?: ReturnType<typeof setInterval>;
  renewing?: Promise<void>;
  promise: Promise<void>;
  writes: Promise<void>;
}

function startOfUtcDay(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function message(error: unknown): string {
  if (error instanceof AiError || error instanceof StudioError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

export class Studio {
  private jobs = new Map<number, Job>();
  private recoveryTimer?: ReturnType<typeof setInterval>;

  constructor(
    readonly store: Store,
    readonly ai: AiProvider,
    private readonly limits = { dailyImageLimit: env.dailyImageLimit },
    /** Verified vehicle profiles add size, design details and reference photos to the car drawings. */
    private readonly vehicles?: Pick<VehicleLibrary, "forDrawing">,
    private readonly heartbeatMs = JOB_HEARTBEAT_MS,
  ) {}

  async recoverInterruptedJobs() {
    return this.store.recoverExpiredJobs();
  }

  startRecoverySchedule() {
    if (this.recoveryTimer) return;
    let running = false;
    this.recoveryTimer = setInterval(async () => {
      if (running) return;
      running = true;
      try { await this.recoverInterruptedJobs(); }
      catch (error) { console.error("[studio] recovery scan failed:", message(error)); }
      finally { running = false; }
    }, this.heartbeatMs);
    this.recoveryTimer.unref();
  }

  // ─── Queries ──────────────────────────────────────────────────────────────

  async usageAccounting() {
    const since = startOfUtcDay();
    return { ...summarizeAttempts(await this.store.listAiAttempts(since)), since: since.toISOString(), storage: this.store.kind, coverage: "recorded_attempts_only" };
  }

  async usage(): Promise<UsageDto> {
    return {
      aiMode: this.ai.mode,
      imagesToday: await this.store.imagesSince(startOfUtcDay()),
      dailyImageLimit: this.limits.dailyImageLimit,
      drawingQuality: env.drawingQuality,
      renderQuality: env.renderQuality,
      storage: this.store.kind,
    };
  }

  async listBuilds(): Promise<BuildSummaryDto[]> {
    const builds = await this.store.listBuilds();
    return Promise.all(builds.map(async b => {
      const set = await this.store.getDrawingSet(b.id);
      const renders = set ? await this.store.latestRenders(b.id, set.id) : [];
      const drawings = set ? await this.store.listDrawings(set.id) : [];
      const hero = renders.find(r => r.angle === "front-three-quarter") ?? renders[0];
      const side = drawings.find(d => d.view === "side");
      return {
        id: b.id,
        name: b.name,
        updatedAt: b.updatedAt.toISOString(),
        stage: renders.length ? "rendered" : set?.status === "approved" ? "approved" : set ? "drawings" : "configure",
        // Small previews: the list would otherwise download every build's full-size render.
        thumbnailUrl: hero ? `/api/renders/${hero.id}?thumb=1` : side ? `/api/builds/${b.id}/drawings/${side.view}?rev=${side.revision}&thumb=1` : null,
      } satisfies BuildSummaryDto;
    }));
  }

  async getBuild(id: number): Promise<BuildDto> {
    const build = await this.requireBuild(id);
    const set = await this.store.getDrawingSet(id);
    const signature = configSignature(build.config);
    const drawings = set ? await this.store.listDrawings(set.id) : [];
    const renders = set ? await this.store.latestRenders(id, set.id) : [];
    await this.store.recoverExpiredJobs(id);
    const job = await this.store.getJob(id);
    const specs = await this.currentSpecs(build);
    return {
      id: build.id,
      name: build.name,
      config: build.config,
      configSignature: signature,
      createdAt: build.createdAt.toISOString(),
      updatedAt: build.updatedAt.toISOString(),
      drawingSet: set ? {
        id: set.id,
        status: set.status,
        configSignature: set.configSignature,
        stale: set.configSignature !== signature,
        notes: set.notes,
        approvedAt: set.approvedAt?.toISOString() ?? null,
        drawings: DRAWING_VIEWS.flatMap(view => {
          const d = drawings.find(x => x.view === view);
          return d ? [{ view, revision: d.revision, url: `/api/builds/${id}/drawings/${view}?rev=${d.revision}`, updatedAt: d.updatedAt.toISOString() }] : [];
        }),
        parts: includedParts(build.config).flatMap(partId => {
          const d = drawings.find(x => x.view === partKey(partId));
          const spec = specs.specs.find(s => s.partId === partId);
          if (!d || !spec) return [];
          // The sheet URL changes with the drawing revision and with the dimensions, so caches stay correct.
          const dimsKey = `${spec.dimensions.length}x${spec.dimensions.width}x${spec.dimensions.height}`;
          return [{
            partId,
            revision: d.revision,
            drawingUrl: `/api/builds/${id}/drawings/${partKey(partId)}?rev=${d.revision}`,
            sheetUrl: `/api/builds/${id}/parts/${partId}/sheet.svg?rev=${d.revision}&dims=${dimsKey}&src=${specs.source}&v=${SHEET_LAYOUT_VERSION}`,
            dimensions: spec.dimensions,
            estimateSource: specs.source,
          }];
        }),
      } : null,
      renders: RENDER_ANGLES.flatMap(angle => {
        const r = renders.find(x => x.angle === angle);
        return r ? [{
          angle, url: `/api/renders/${r.id}`, createdAt: r.createdAt.toISOString(),
          current: !!set?.approvedAt && r.createdAt >= set.approvedAt,
        }] : [];
      }),
      job: job ? { kind: job.kind, pending: [...job.pending], failed: [...job.failed], startedAt: job.startedAt, done: job.done, ...(job.retry ? { retry: job.retry } : {}) } : null,
    };
  }

  // ─── Builds ───────────────────────────────────────────────────────────────

  async createBuild(name: string, config: BuildConfig) {
    return this.getBuild((await this.store.createBuild(name, config)).id);
  }

  /**
   * A new build with the same car and kit settings, to try a variation. Drawings and
   * renders are not copied: they belong to the exact settings they were approved for.
   */
  async duplicateBuild(id: number) {
    const build = await this.requireBuild(id);
    const name = `${build.name.slice(0, 73)} (copy)`;
    return this.createBuild(name, build.config);
  }

  async updateBuild(id: number, patch: { name?: string; config?: BuildConfig }) {
    return this.withBuildLock(id, async () => {
      await this.assertIdle(id);
      if (!(await this.store.updateBuild(id, patch))) throw new StudioError("Build not found.", 404, "NOT_FOUND");
      return this.getBuild(id);
    });
  }

  async deleteBuild(id: number) {
    return this.withBuildLock(id, async () => {
      await this.assertIdle(id);
      if (!(await this.store.deleteBuild(id))) throw new StudioError("Build not found.", 404, "NOT_FOUND");
      this.jobs.delete(id);
    });
  }

  // ─── Drawings ─────────────────────────────────────────────────────────────

  /**
   * Fresh drawing set for the current config: the 4 whole-car views, then one
   * close-up per included kit part. Replaces any previous set and its renders.
   */
  private async costScope(id: number, action: string, payload: unknown) {
    const build = await this.requireBuild(id);
    const set = await this.store.getDrawingSet(id);
    const job = await this.store.getJob(id);
    return { id, action, payload, config: build.config, updatedAt: build.updatedAt.toISOString(),
      set: set ? { id: set.id, signature: set.configSignature, status: set.status, approval: set.approvedAt?.toISOString() ?? null, notes: set.notes } : null,
      job: job ? { startedAt: job.startedAt, done: job.done, retry: job.retry } : null };
  }

  async estimateCost(id: number, action: "drawings" | "redraw" | "retry" | "renders" | "export", payload: { views?: DrawingKey[]; notes?: string; items?: string[]; angles?: RenderAngle[]; retryId?: string; startedAt?: string; confirm?: boolean }) {
    return this.withBuildLock(id, async () => {
      await this.assertIdle(id);
      const build = await this.requireBuild(id);
      const parts = includedParts(build.config);
      const plan: PlannedItem[] = [];
      const previous = await this.store.getJob(id);
      const render = action === "renders" || (action === "retry" && previous?.kind === "renders");
      const keys = action === "drawings" ? [...DRAWING_VIEWS, ...parts.map(partKey)] : action === "redraw" ? payload.views ?? [] : action === "retry" ? payload.items ?? [] : action === "renders" ? payload.angles ?? [] : [];
      if (keys.length) plan.push({ operation: render ? "render" : "drawing", model: env.imageModel, endpoints: ["images.generate", "images.edit"], count: new Set(keys).size });
      if (action === "export" || (!render && keys.some(k => k.startsWith("part:")))) plan.push({ operation: "spec", model: env.textModel, endpoints: ["chat.completions"], count: 1 });
      return makeCostQuote(this.store, this.ai.mode, await this.costScope(id, action, payload), plan);
    });
  }

  private async confirmedCost<T>(id: number, action: string, payload: unknown, quoteId: string | undefined, work: () => Promise<T>) {
    return withCostConfirmation(this.store, this.ai.mode, quoteId, await this.costScope(id, action, payload), work);
  }

  async generateDrawings(id: number, quoteId?: string): Promise<BuildDto> {
    return this.withBuildLock(id, () => this.confirmedCost(id, "drawings", {}, quoteId, async () => {
      const build = await this.requireBuild(id);
      await this.assertIdle(id);
      const parts = includedParts(build.config);
      await this.assertBudget(DRAWING_VIEWS.length + parts.length);
      let set: DrawingSetRow;
      await this.startJob(id, "drawings", [...DRAWING_VIEWS, ...parts.map(partKey)], async job => {
        await this.drawViews(build, set, [...DRAWING_VIEWS], null, job);
        await this.drawParts(build, set, parts, null, job);
      }, async job => {
        set = await this.store.createDrawingSet(id, configSignature(build.config));
        job.retry = this.retryContext(job, set);
      });
      return this.getBuild(id);
    }));
  }

  async redraw(id: number, keys: DrawingKey[], notes: string, quoteId?: string): Promise<BuildDto> {
    return this.withBuildLock(id, () => this.confirmedCost(id, "redraw", { views: keys, notes }, quoteId, async () => {
      const build = await this.requireBuild(id);
      await this.assertIdle(id);
      const set = await this.requireSet(id);
      if (set.status === "approved") throw new StudioError("Reopen the approved drawings before redrawing.", 409, "DRAWINGS_APPROVED");
      if (set.configSignature !== configSignature(build.config)) {
        throw new StudioError("The build changed since these drawings were made. Generate new drawings instead.", 409, "DRAWINGS_STALE");
      }
      const views = DRAWING_VIEWS.filter(v => keys.includes(v));
      const parts = includedParts(build.config).filter(p => keys.includes(partKey(p)));
      if (views.length + parts.length === 0) throw new StudioError("Pick at least one drawing to redraw.", 400, "NO_VIEWS");
      await this.assertBudget(views.length + parts.length);
      await this.startJob(id, "redraw", [...views, ...parts.map(partKey)], async job => {
        if (views.length) await this.drawViews(build, set, views, notes, job);
        if (parts.length) await this.drawParts(build, set, parts, notes, job);
      }, async job => {
        await this.store.updateDrawingSet(set.id, { notes });
        job.retry = this.retryContext(job, set);
      });
      return this.getBuild(id);
    }));
  }

  private retryContext(job: Job, set: DrawingSetRow): NonNullable<JobDto["retry"]> {
    return { id: job.owner, setId: set.id, signature: set.configSignature, approval: set.approvedAt?.toISOString() ?? null, counts: {} };
  }

  async retryFailed(id: number, retryId: string, startedAt: string, items: string[], confirm: boolean, quoteId?: string): Promise<BuildDto> {
    return this.withBuildLock(id, () => this.confirmedCost(id, "retry", { retryId, startedAt, items, confirm }, quoteId, async () => {
      const build = await this.requireBuild(id);
      await this.assertIdle(id);
      if (!confirm) throw new StudioError("Confirm that retrying may incur another AI charge.", 400, "RETRY_CONFIRM_REQUIRED");
      const previous = await this.store.getJob(id);
      const context = previous?.retry;
      if (!previous?.done || !context || context.id !== retryId || previous.startedAt !== startedAt) {
        throw new StudioError("The retry request is stale. Refresh the build.", 409, "RETRY_STALE");
      }
      const set = await this.requireSet(id);
      if (set.id !== context.setId || configSignature(build.config) !== context.signature ||
          set.configSignature !== context.signature || (set.approvedAt?.toISOString() ?? null) !== context.approval) {
        throw new StudioError("The drawing set or approval has changed. Refresh the build.", 409, "RETRY_STALE");
      }
      const unique = [...new Set(items)];
      if (!unique.length || unique.length !== items.length || unique.some(item => !previous.failed.some(f => f.item === item))) {
        throw new StudioError("Select only failed items, once each.", 400, "RETRY_ITEMS");
      }
      const counts = { ...context.counts };
      for (const item of unique) {
        if ((counts[item] ?? 0) >= 2) throw new StudioError("This item has reached its two-retry limit.", 409, "RETRY_LIMIT");
        counts[item] = (counts[item] ?? 0) + 1;
      }
      const retry = { ...context, id: randomUUID(), counts };
      const retained = previous.failed.filter(f => !unique.includes(f.item));
      if (previous.kind === "renders") {
        if (!unique.every(item => (RENDER_ANGLES as readonly string[]).includes(item))) throw new StudioError("Invalid retry angle.", 400, "RETRY_ITEMS");
        return this.renderLocked(id, unique as RenderAngle[], retry, retained);
      }
      if (set.status !== "draft") throw new StudioError("Reopen the drawings before retrying.", 409, "DRAWINGS_APPROVED");
      const views = DRAWING_VIEWS.filter(view => unique.includes(view));
      const parts = includedParts(build.config).filter(part => unique.includes(partKey(part)));
      if (views.length + parts.length !== unique.length) throw new StudioError("Invalid retry drawing.", 400, "RETRY_ITEMS");
      await this.assertBudget(unique.length);
      await this.startJob(id, previous.kind, unique, async job => {
        if (views.length) await this.drawViews(build, set, views, previous.kind === "drawings" ? null : set.notes, job);
        if (parts.length) await this.drawParts(build, set, parts, previous.kind === "drawings" ? null : set.notes, job);
      }, undefined, retry, retained);
      return this.getBuild(id);
    }));
  }

  async approve(id: number): Promise<BuildDto> {
    return this.withBuildLock(id, async () => {
      const build = await this.requireBuild(id);
      await this.assertIdle(id);
      const set = await this.requireSet(id);
      if (set.configSignature !== configSignature(build.config)) {
        throw new StudioError("The build changed since these drawings were made. Generate new drawings first.", 409, "DRAWINGS_STALE");
      }
      const drawings = await this.store.listDrawings(set.id);
      const missing = [
        ...DRAWING_VIEWS.filter(v => !drawings.some(d => d.view === v)).map(v => DRAWING_VIEW_LABELS[v].toLowerCase()),
        ...includedParts(build.config).filter(p => !drawings.some(d => d.view === partKey(p))).map(p => `${PART_LABELS[p].toLowerCase()} close-up`),
      ];
      if (missing.length) throw new StudioError(`Missing drawings: ${missing.join(", ")}. Redraw them before approving.`, 409, "DRAWINGS_INCOMPLETE");
      await this.store.updateDrawingSet(set.id, { status: "approved", approvedAt: new Date() });
      return this.getBuild(id);
    });
  }

  async reopen(id: number): Promise<BuildDto> {
    return this.withBuildLock(id, async () => {
      await this.assertIdle(id);
      const set = await this.requireSet(id);
      await this.store.updateDrawingSet(set.id, { status: "draft" });
      return this.getBuild(id);
    });
  }

  private async drawViews(build: BuildRow, set: DrawingSetRow, views: DrawingView[], notes: string | null, job: Job) {
    // The side elevation anchors the other views, so it is always drawn first.
    const ordered = views.includes("side") ? ["side" as const, ...views.filter(v => v !== "side")] : views;
    const loadSide = async (): Promise<Img | null> => {
      const side = await this.store.getDrawing(set.id, "side");
      return side ? { data: side.data, mime: side.mime } : null;
    };
    const { make, model, year } = build.config;
    const profile = (await this.vehicles?.forDrawing({ make, model, year })) ?? null;
    const drawOne = async (view: DrawingView) => {
      const previous = notes ? await this.store.getDrawing(set.id, view) : null;
      const side = await loadSide();
      await this.requireOwnership(job);
      if (job.halt) throw new AiError(job.halt, 429, "AI_PAUSED");
      const result = await this.ai.image({
        signal: job.controller.signal,
        kind: "drawing",
        prompt: drawingPrompt(build.config, view, notes, profile),
        quality: env.drawingQuality,
        conditioning: drawingConditioning(view, side, previous ? { data: previous.data, mime: previous.mime } : null, profile),
        mockLabel: `${build.config.make} ${build.config.model} — ${view.toUpperCase()} VIEW`,
      });
      await this.store.recordUsage("drawing", result.inputTokens, result.outputTokens);
      console.log(`[studio] drawing ${view} (${env.drawingQuality}): ${result.inputTokens} in / ${result.outputTokens} out tokens`);
      await this.ownedWrite(job, () => this.store.putDrawing(set.id, view, result));
    };
    if (ordered[0] === "side") {
      await this.runItem(job, "side", () => drawOne("side"));
      if (job.failed.some(f => f.item === "side") && !(await loadSide())) {
        // Without a side anchor the other views would drift; stop and let the user retry.
        for (const view of ordered.slice(1)) await this.finishItem(job, view, "Skipped because the side view failed.");
        return;
      }
    }
    await this.settleWorkers(ordered.filter(v => v !== "side").map(view => this.runItem(job, view, () => drawOne(view))));
  }

  /** One close-up per part, each matched to the approved car view it is measured in. */
  private async drawParts(build: BuildRow, set: DrawingSetRow, parts: PartId[], notes: string | null, job: Job) {
    if (!parts.length) return;
    // Specs first (one cheap text call, cached): each drawing is told the spec's mounting-hole
    // count, so the drawing agrees with the number printed in its sheet's title block.
    if (job.halt) {
      for (const part of parts) await this.finishItem(job, partKey(part), job.halt, "AI_PAUSED");
      return;
    }
    const queue: PartId[] = [];
    for (const part of parts) {
      if (await this.store.getDrawing(set.id, PART_SHEET_VIEWS[part].view)) queue.push(part);
      else await this.finishItem(job, partKey(part), `Skipped because the ${DRAWING_VIEW_LABELS[PART_SHEET_VIEWS[part].view].toLowerCase()} is missing.`);
    }
    if (!queue.length) return;
    const specs = await this.ensurePartSpecs(build, job);
    const worker = async () => {
      for (let part = queue.shift(); part; part = queue.shift()) {
        const partId = part;
        const key = partKey(partId);
        const carView = await this.store.getDrawing(set.id, PART_SHEET_VIEWS[partId].view);
        if (!carView) {
          await this.finishItem(job, key, `Skipped because the ${DRAWING_VIEW_LABELS[PART_SHEET_VIEWS[partId].view].toLowerCase()} is missing.`);
          continue;
        }
        await this.runItem(job, key, async () => {
          const previous = notes ? await this.store.getDrawing(set.id, key) : null;
          await this.requireOwnership(job);
          if (job.halt) throw new AiError(job.halt, 429, "AI_PAUSED");
          const result = await this.ai.image({
            signal: job.controller.signal,
            kind: "drawing",
            prompt: partDrawingPrompt(build.config, partId, notes, specs.specs.find(s => s.partId === partId)?.mountingPoints),
            quality: env.drawingQuality,
            conditioning: partConditioning(partId, { data: carView.data, mime: carView.mime }, previous ? { data: previous.data, mime: previous.mime } : null),
            mockLabel: `${PART_LABELS[partId].toUpperCase()} — CLOSE-UP`,
          });
          await this.store.recordUsage("drawing", result.inputTokens, result.outputTokens);
          console.log(`[studio] part ${partId} (${env.drawingQuality}): ${result.inputTokens} in / ${result.outputTokens} out tokens`);
          await this.ownedWrite(job, () => this.store.putDrawing(set.id, key, result));
        });
      }
    };
    await this.settleWorkers([worker(), worker(), worker()]);
  }

  /** The selected car's verified size, when the vehicle library has a verified profile for it. */
  private async vehicleFacts(config: BuildConfig): Promise<VehicleFacts | null> {
    const profile = (await this.vehicles?.forDrawing({ make: config.make, model: config.model, year: config.year })) ?? null;
    return profile ? { generation: profile.generation, yearFrom: profile.yearFrom, yearTo: profile.yearTo, dimensions: profile.dimensions } : null;
  }

  /** Part dimensions for the current config and the car's verified size, cached per both. */
  private async ensurePartSpecs(build: BuildRow, job?: Job): Promise<PartSpecCache> {
    const vehicle = await this.vehicleFacts(build.config);
    const signature = specsKey(build.config, vehicle);
    const cached = await this.store.getPartSpecs(build.id);
    if (cached && cached.signature === signature) return cached;
    if (job) await this.requireOwnership(job);
    const generated = await generatePartSpecs(this.ai, build.config, vehicle, job?.controller.signal);
    if (generated.source === "ai") await this.store.recordUsage("spec", generated.inputTokens, generated.outputTokens);
    const cache: PartSpecCache = { signature, specs: generated.specs, source: generated.source };
    if (job) await this.ownedWrite(job, () => this.store.putPartSpecs(build.id, cache));
    else await this.store.putPartSpecs(build.id, cache);
    return cache;
  }

  /** Cached specs if current, otherwise rule-based estimates (never calls the AI). */
  private async currentSpecs(build: BuildRow): Promise<PartSpecCache> {
    const vehicle = await this.vehicleFacts(build.config);
    const signature = specsKey(build.config, vehicle);
    const cached = await this.store.getPartSpecs(build.id);
    return cached && cached.signature === signature ? cached : { signature, specs: estimatePartSpecs(build.config, vehicle), source: "estimate" };
  }

  /** The measured production sheet (SVG) for one part's current close-up drawing. */
  async partSheet(id: number, partId: PartId): Promise<string> {
    const build = await this.requireBuild(id);
    const set = await this.requireSet(id);
    const drawing = await this.store.getDrawing(set.id, partKey(partId));
    const specs = await this.currentSpecs(build);
    const spec = specs.specs.find(s => s.partId === partId);
    if (!drawing || !spec) throw new StudioError("Part drawing not found.", 404, "NOT_FOUND");
    return buildPartSheetSvg({
      partId, spec, source: specs.source, config: build.config,
      image: { data: drawing.data, mime: drawing.mime },
      revision: drawing.revision,
      drawingNumber: partDrawingNumber(id, partId),
      date: drawing.updatedAt.toISOString().slice(0, 10),
    });
  }

  // ─── Renders ──────────────────────────────────────────────────────────────

  async render(id: number, angles: RenderAngle[], quoteId?: string): Promise<BuildDto> {
    return this.withBuildLock(id, () => this.confirmedCost(id, "renders", { angles }, quoteId, () => this.renderLocked(id, angles)));
  }

  private async renderLocked(id: number, angles: RenderAngle[], retry?: JobDto["retry"], retained: JobDto["failed"] = []): Promise<BuildDto> {
      const build = await this.requireBuild(id);
      await this.assertIdle(id);
      const set = await this.requireSet(id);
      if (set.status !== "approved") throw new StudioError("Approve the drawings before rendering.", 409, "DRAWINGS_NOT_APPROVED");
      if (set.configSignature !== configSignature(build.config)) {
        throw new StudioError("The build changed since the drawings were approved. Generate and approve new drawings first.", 409, "DRAWINGS_STALE");
      }
      const unique = RENDER_ANGLES.filter(a => angles.includes(a));
      if (unique.length === 0) throw new StudioError("Pick at least one angle to render.", 400, "NO_ANGLES");
      await this.assertBudget(unique.length);
      const drawingRows = await this.store.listDrawings(set.id, true);
      const drawings = Object.fromEntries(drawingRows.map(d => [d.view, { data: d.data, mime: d.mime }])) as Partial<Record<DrawingView, Img>>;
      // Renders the designer kept (current ones for angles not being redone) set the look;
      // they go first so the new angles match them.
      const approvedAt = set.approvedAt;
      const kept = approvedAt
        ? (await this.store.latestRenders(id, set.id, true)).filter(r => r.createdAt >= approvedAt && !unique.includes(r.angle))
        : [];
      const finished: FinishReference[] = kept.map(r => ({ angle: r.angle, data: r.data, mime: r.mime }));
      await this.startJob(id, "renders", unique, async job => {
        // Straight-on views are made from a drawing in place, so they come out most faithful;
        // they go first and the 3/4 angles then match their paint and materials.
        const phases = [unique.filter(a => RENDER_BASE_VIEW[a]), unique.filter(a => !RENDER_BASE_VIEW[a])];
        for (const phase of phases) {
          const references = [...finished];
          // Two at a time keeps provider load predictable without making the user wait for each angle.
          const queue = [...phase];
          const worker = async () => {
            for (let angle = queue.shift(); angle; angle = queue.shift()) {
              const current = angle;
              await this.runItem(job, current, async () => {
                await this.requireOwnership(job);
                if (job.halt) throw new AiError(job.halt, 429, "AI_PAUSED");
                const result = await this.ai.image({
                  signal: job.controller.signal,
                  kind: "render",
                  prompt: renderPrompt(build.config, current),
                  quality: env.renderQuality,
                  conditioning: renderConditioning(current, drawings, references),
                  mockLabel: `${build.config.make} ${build.config.model} — ${current.toUpperCase()}`,
                });
                await this.store.recordUsage("render", result.inputTokens, result.outputTokens);
                console.log(`[studio] render ${current} (${env.renderQuality}): ${result.inputTokens} in / ${result.outputTokens} out tokens`);
                await this.ownedWrite(job, () => this.store.addRender(id, set.id, current, result));
                finished.push({ angle: current, data: result.data, mime: result.mime });
              });
            }
          };
          await this.settleWorkers([worker(), worker()]);
        }
      }, undefined, retry ?? { id: randomUUID(), setId: set.id, signature: set.configSignature, approval: set.approvedAt?.toISOString() ?? null, counts: {} }, retained);
      return this.getBuild(id);
  }

  // ─── Export ───────────────────────────────────────────────────────────────

  async exportBuild(id: number, quoteId?: string): Promise<{ filename: string; zip: Buffer }> {
    return this.withBuildLock(id, () => this.confirmedCost(id, "export", {}, quoteId, async () => {
      const build = await this.requireBuild(id);
      await this.assertIdle(id);
      const set = await this.requireSet(id);
      const signature = configSignature(build.config);
      if (set.status !== "approved" || !set.approvedAt) {
        throw new StudioError("Approve the drawings before exporting a production package.", 409, "DRAWINGS_NOT_APPROVED");
      }
      if (set.configSignature !== signature) {
        throw new StudioError("The build changed since the drawings were approved. Approve new drawings before exporting.", 409, "DRAWINGS_STALE");
      }
      const cache = await this.ensurePartSpecs(build);
      const approvedAt = set.approvedAt;
      const renders = (await this.store.latestRenders(id, set.id, true)).filter(r => r.createdAt >= approvedAt);
      const partSheets = await Promise.all(includedParts(build.config).map(async partId => {
        const drawing = await this.store.getDrawing(set.id, partKey(partId));
        return drawing ? { partId, drawing: { data: drawing.data, mime: drawing.mime }, svg: await this.partSheet(id, partId) } : null;
      }));
      const zip = await buildExportZip({
        buildId: id,
        name: build.name,
        config: build.config,
        configSignature: signature,
        approvedAt,
        drawings: (await this.store.listDrawings(set.id, true)).filter((d): d is typeof d & { view: DrawingView } => !d.view.startsWith("part:")),
        partSheets: partSheets.filter(s => s !== null),
        renders,
        specs: cache.specs,
        specSource: cache.source,
        vehicle: await this.vehicleFacts(build.config),
      });
      return { filename: `${slug(build.name)}-production.zip`, zip };
    }));
  }

  // ─── Jobs ─────────────────────────────────────────────────────────────────

  /** Resolves when the build's running job (if any) finishes. Used by tests. */
  async waitForJob(id: number) {
    await this.jobs.get(id)?.promise;
  }

  private async withBuildLock<T>(id: number, work: () => Promise<T>): Promise<T> {
    try {
      await this.store.recoverExpiredJobs(id);
      return await this.store.withBuildLock(id, work);
    }
    catch (error) {
      if (error instanceof BuildLockBusyError) throw new StudioError("A build operation is already running.", 409, "JOB_RUNNING");
      throw error;
    }
  }

  private async startJob(id: number, kind: JobDto["kind"], items: string[], run: (job: Job) => Promise<void>, prepare?: (job: Job) => Promise<void>, retry?: JobDto["retry"], retained: JobDto["failed"] = []) {
    const job: Job = {
      buildId: id, owner: randomUUID(), controller: new AbortController(), kind, pending: [...items], failed: retained.map(f => ({ ...f })), retry, startedAt: new Date().toISOString(),
      done: false, promise: Promise.resolve(), writes: Promise.resolve(),
    };
    // Atomic database ownership is established before any destructive preparation or AI work.
    if (!(await this.store.claimJob(id, job.owner, this.snapshot(job)))) {
      throw new StudioError("Generation is still running for this build.", 409, "JOB_RUNNING");
    }
    const previous = this.jobs.get(id);
    if (previous && !previous.done) this.loseOwnership(previous);
    this.jobs.set(id, job);
    this.startHeartbeat(job);
    try {
      if (prepare) {
        await this.store.withOwnedJob(id, job.owner, () => prepare(job));
        await this.persistJob(job);
      }
    } catch (error) {
      try {
        for (const item of [...job.pending]) await this.finishItem(job, item, message(error), error instanceof AiError ? error.code : undefined);
        job.done = true;
        await this.persistJob(job);
      } finally {
        this.stopHeartbeat(job);
        if (this.jobs.get(id) === job) this.jobs.delete(id);
      }
      throw error;
    }
    job.promise = Promise.resolve().then(() => run(job))
      .catch(async error => {
        for (const item of [...job.pending]) await this.finishItem(job, item, message(error));
      })
      .then(async () => {
        // Never publish a completed state until all earlier snapshots are durable.
        await job.writes;
        job.done = true;
        try { await this.persistJob(job); }
        catch (error) { job.done = false; throw error; }
      })
      .catch(error => {
        // Keep the last durable state visible; do not silently retry paid work.
        this.loseOwnership(job);
        console.error("[studio] unable to persist generation progress:", message(error));
      })
      .finally(() => {
        this.stopHeartbeat(job);
        if (this.jobs.get(id) === job && job.controller.signal.aborted) this.jobs.delete(id);
      });
  }

  private startHeartbeat(job: Job) {
    job.heartbeat = setInterval(() => {
      if (job.renewing || job.done || job.controller.signal.aborted) return;
      job.renewing = this.store.renewJob(job.buildId, job.owner).then(ok => {
        if (!ok && !job.done) this.loseOwnership(job);
      }).catch(() => { if (!job.done) this.loseOwnership(job); })
        .finally(() => { job.renewing = undefined; });
    }, this.heartbeatMs);
    job.heartbeat.unref();
  }

  private stopHeartbeat(job: Job) {
    if (job.heartbeat) clearInterval(job.heartbeat);
    job.heartbeat = undefined;
  }

  private loseOwnership(job: Job) {
    job.controller.abort(new JobOwnershipLostError());
    this.stopHeartbeat(job);
  }

  private async requireOwnership(job: Job) {
    if (job.controller.signal.aborted) throw new JobOwnershipLostError();
    try {
      if (!(await this.store.renewJob(job.buildId, job.owner))) throw new JobOwnershipLostError();
    } catch (error) {
      this.loseOwnership(job);
      throw error;
    }
    if (job.controller.signal.aborted) throw new JobOwnershipLostError();
  }

  private async ownedWrite<T>(job: Job, work: () => Promise<T>): Promise<T> {
    if (job.controller.signal.aborted) throw new JobOwnershipLostError();
    try { return await this.store.withOwnedJob(job.buildId, job.owner, work); }
    catch (error) {
      if (error instanceof JobOwnershipLostError) this.loseOwnership(job);
      throw error;
    }
  }

  private snapshot(job: Job): JobDto {
    return {
      kind: job.kind, pending: [...job.pending], failed: job.failed.map(f => ({ ...f })),
      startedAt: job.startedAt, done: job.done, ...(job.retry ? { retry: job.retry } : {}),
    };
  }

  private persistJob(job: Job): Promise<void> {
    const snapshot = this.snapshot(job);
    // Snapshot at mutation time, serialize writes so parallel workers cannot regress progress.
    job.writes = job.writes.then(async () => {
      if (job.controller.signal.aborted || !(await this.store.saveJob(job.buildId, job.owner, snapshot))) {
        this.loseOwnership(job);
        throw new JobOwnershipLostError();
      }
    });
    return job.writes;
  }

  private async settleWorkers(workers: Promise<void>[]) {
    const results = await Promise.allSettled(workers);
    const failed = results.find(r => r.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  private async runItem(job: Job, item: string, work: () => Promise<void>) {
    let failure: string | null = null;
    let code: string | undefined;
    if (job.halt) { await this.finishItem(job, item, job.halt, "AI_PAUSED"); return; }
    await this.requireOwnership(job);
    try {
      await work();
    } catch (error) {
      if (error instanceof JobOwnershipLostError || job.controller.signal.aborted) throw error;
      failure = message(error);
      if (error instanceof AiError) {
        code = error.code;
        if ((["AI_QUOTA", "AI_RATE_LIMIT", "AI_NOT_CONFIGURED", "AI_ACCOUNTING_UNAVAILABLE"].includes(code) || code.startsWith("AI_BUDGET_") || code === "AI_CONFIRMATION_REQUIRED")) job.halt = "Generation paused after a provider limit or configuration failure. Resolve the issue before retrying.";
      }
      console.error(`[studio] ${job.kind} ${item} failed:`, failure);
    }
    await this.finishItem(job, item, failure, code);
  }

  private async finishItem(job: Job, item: string, error: string | null, code?: string) {
    if (!job.pending.includes(item)) return;
    job.pending = job.pending.filter(p => p !== item);
    if (error) job.failed.push({ item, error, ...(code ? { code } : {}) });
    await this.persistJob(job);
  }

  private async assertIdle(id: number) {
    const local = this.jobs.get(id);
    const stored = await this.store.getJob(id);
    if (local && !local.done && (!stored || stored.done)) {
      this.loseOwnership(local);
    }
    if (stored && !stored.done) {
      throw new StudioError("Generation is still running for this build.", 409, "JOB_RUNNING");
    }
  }

  private async assertBudget(images: number) {
    const used = await this.store.imagesSince(startOfUtcDay());
    if (used + images > this.limits.dailyImageLimit) {
      throw new StudioError(
        `Daily image limit reached (${used}/${this.limits.dailyImageLimit}). It resets at 00:00 UTC, or raise DAILY_IMAGE_LIMIT.`,
        429, "DAILY_LIMIT",
      );
    }
  }

  private async requireBuild(id: number): Promise<BuildRow> {
    const build = await this.store.getBuild(id);
    if (!build) throw new StudioError("Build not found.", 404, "NOT_FOUND");
    return build;
  }

  private async requireSet(id: number): Promise<DrawingSetRow> {
    const set = await this.store.getDrawingSet(id);
    if (!set) throw new StudioError("Generate drawings first.", 409, "NO_DRAWINGS");
    return set;
  }
}
