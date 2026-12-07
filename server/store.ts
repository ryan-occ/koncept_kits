import type { AiControl, AiControlEvent } from "../shared/ai-control";
import { fingerprint, ConfirmationError, type CostQuote } from "./ai-confirmation";
import { BudgetError, evaluateBudget, BudgetPolicySchema, type BudgetPolicy } from "./ai-budget";
import type { AiAttempt, AiAttemptResult } from "./ai-accounting";
/**
 * Persistence for a single-user studio: builds, one current drawing set per
 * build (with per-view revisions), renders, cached part specs and image usage.
 * Images live in Postgres as bytea — no object-storage sidecar needed.
 */
import pg from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  favoriteVehicleKey, type BuildConfig, type DrawingKey, type FavoriteVehicle, type FavoriteVehicleImportResult, type RenderAngle, type JobDto,
} from "../shared/types";
import type { PartSpec } from "./domain/part-specs";

export interface BuildRow {
  id: number;
  name: string;
  config: BuildConfig;
  createdAt: Date;
  updatedAt: Date;
}

export interface DrawingSetRow {
  id: number;
  buildId: number;
  configSignature: string;
  status: "draft" | "approved";
  notes: string | null;
  approvedAt: Date | null;
  createdAt: Date;
}

export interface DrawingRow {
  setId: number;
  view: DrawingKey;
  revision: number;
  data: Buffer;
  mime: string;
  updatedAt: Date;
}

export interface RenderRow {
  id: number;
  buildId: number;
  setId: number;
  angle: RenderAngle;
  data: Buffer;
  mime: string;
  createdAt: Date;
}

export interface PartSpecCache {
  signature: string;
  specs: PartSpec[];
  source: "ai" | "estimate";
}

export const JOB_LEASE_MS = 120_000;
export const JOB_HEARTBEAT_MS = 20_000;
export const INTERRUPTED_MESSAGE = "Generation interrupted; provider outcome may be uncertain. Review saved outputs before retrying.";
export class JobOwnershipLostError extends Error {
  constructor() { super("Generation ownership or lease lost."); }
}
function interrupted(job: JobDto): JobDto {
  return { ...job, done: true, pending: [], failed: [...job.failed, ...job.pending.map(item => ({ item, error: INTERRUPTED_MESSAGE }))] };
}

export class BuildLockBusyError extends Error {
  constructor() { super("Build operation already in progress."); }
}

export interface Store {
  readonly kind: "postgres" | "memory";
  init(): Promise<void>;
  listBuilds(): Promise<BuildRow[]>;
  getBuild(id: number): Promise<BuildRow | null>;
  createBuild(name: string, config: BuildConfig): Promise<BuildRow>;
  updateBuild(id: number, patch: { name?: string; config?: BuildConfig }): Promise<BuildRow | null>;
  deleteBuild(id: number): Promise<boolean>;
  /** Serialize admission and build mutations, not long-running AI work. */
  withBuildLock<T>(buildId: number, work: () => Promise<T>): Promise<T>;
  getJob(buildId: number): Promise<JobDto | null>;
  claimJob(buildId: number, owner: string, job: JobDto): Promise<boolean>;
  saveJob(buildId: number, owner: string, job: JobDto): Promise<boolean>;
  renewJob(buildId: number, owner: string): Promise<boolean>;
  recoverExpiredJobs(buildId?: number): Promise<number>;
  withOwnedJob<T>(buildId: number, owner: string, work: () => Promise<T>): Promise<T>;
  listFavoriteGroups(): Promise<string[]>;
  createFavoriteGroup(name: string): Promise<string>;
  listFavoriteVehicles(): Promise<FavoriteVehicle[]>;
  saveFavoriteVehicle(favorite: FavoriteVehicle): Promise<FavoriteVehicle>;
  deleteFavoriteVehicle(favorite: FavoriteVehicle): Promise<boolean>;
  importFavoriteBundle(groups: string[], favorites: FavoriteVehicle[]): Promise<FavoriteVehicleImportResult>;

  /** Replaces any existing set (and its renders) for the build. */
  createDrawingSet(buildId: number, configSignature: string): Promise<DrawingSetRow>;
  getDrawingSet(buildId: number): Promise<DrawingSetRow | null>;
  updateDrawingSet(setId: number, patch: Partial<Pick<DrawingSetRow, "status" | "notes" | "approvedAt">>): Promise<void>;
  putDrawing(setId: number, view: DrawingKey, image: { data: Buffer; mime: string }): Promise<DrawingRow>;
  listDrawings(setId: number, withData?: boolean): Promise<DrawingRow[]>;
  getDrawing(setId: number, view: DrawingKey): Promise<DrawingRow | null>;

  addRender(buildId: number, setId: number, angle: RenderAngle, image: { data: Buffer; mime: string }): Promise<RenderRow>;
  /** Latest render per angle for the build's current set. */
  latestRenders(buildId: number, setId: number, withData?: boolean): Promise<RenderRow[]>;
  getRender(id: number): Promise<RenderRow | null>;

  getPartSpecs(buildId: number): Promise<PartSpecCache | null>;
  putPartSpecs(buildId: number, cache: PartSpecCache): Promise<void>;

  getAiControl(): Promise<AiControl>;
  listAiControlEvents(): Promise<AiControlEvent[]>;
  changeAiControl(suspended: boolean, expectedRevision: number, reason: string): Promise<AiControl>;
  saveCostQuote(quote: CostQuote): Promise<void>;
  consumeCostQuote(id: string, fingerprint: string, policyHash: string): Promise<CostQuote | null>;
  getBudgetPolicy(): Promise<BudgetPolicy | null>;
  setBudgetPolicy(policy: BudgetPolicy): Promise<void>;
  beginAiAttempt(attempt: AiAttempt): Promise<void>;
  finishAiAttempt(id: string, result: AiAttemptResult): Promise<void>;
  listAiAttempts(since: Date): Promise<AiAttempt[]>;
  recordUsage(kind: "drawing" | "render" | "spec" | "research", inputTokens: number, outputTokens: number): Promise<void>;
  imagesSince(since: Date): Promise<number>;
}

// ─── In-memory (local dev without DATABASE_URL, and tests) ──────────────────

export class MemoryStore implements Store {
  readonly kind = "memory" as const;
  private seq = 1;
  private builds = new Map<number, BuildRow>();
  private sets = new Map<number, DrawingSetRow>();
  private drawings: DrawingRow[] = [];
  private renders: RenderRow[] = [];
  private specs = new Map<number, PartSpecCache>();
  private jobs = new Map<number, { owner: string | null; snapshot: JobDto; expiresAt: number }>();
  private ownedWrites = new Set<number>();
  private buildLocks = new Set<number>();
  private favoriteVehicles = new Map<string, FavoriteVehicle>();
  private favoriteGroups = new Map<string, string>([["favorites", "Favorites"]]);
  private aiControl: AiControl = { suspended: false, revision: 0, changedAt: null };
  private aiControlEvents: AiControlEvent[] = [];
  async getAiControl() { return structuredClone(this.aiControl); }
  async listAiControlEvents() { return structuredClone(this.aiControlEvents.slice(-100).reverse()); }
  async changeAiControl(suspended: boolean, expectedRevision: number, reason: string) {
    if (expectedRevision !== this.aiControl.revision || suspended === this.aiControl.suspended) throw new ConfirmationError("Emergency control changed; refresh before trying again.");
    this.aiControl = { suspended, revision: expectedRevision + 1, changedAt: new Date().toISOString() };
    this.aiControlEvents.push({ ...this.aiControl, reason });
    this.costQuotes.clear();
    return structuredClone(this.aiControl);
  }
  private costQuotes = new Map<string, CostQuote>();
  async saveCostQuote(quote: CostQuote) {
    for (const [id, q] of this.costQuotes) if (Date.parse(q.expiresAt) <= Date.now()) this.costQuotes.delete(id);
    if (this.costQuotes.has(quote.id)) throw new Error("Duplicate quote");
    this.costQuotes.set(quote.id, structuredClone(quote));
  }
  async consumeCostQuote(id: string, scope: string, policyHash: string) {
    const q = this.costQuotes.get(id);
    if (q?.mode === "live" && (this.aiControl.suspended || q.controlRevision !== this.aiControl.revision)) return null;
    if (!q || Date.parse(q.expiresAt) <= Date.now() || q.fingerprint !== scope || q.policyHash !== policyHash || fingerprint(q.mode === "live" ? this.budgetPolicy : null) !== policyHash) return null;
    this.costQuotes.delete(id);
    return structuredClone(q);
  }
  private budgetPolicy: BudgetPolicy | null = null;
  async getBudgetPolicy() { return structuredClone(this.budgetPolicy); }
  async setBudgetPolicy(policy: BudgetPolicy) { this.budgetPolicy = structuredClone(BudgetPolicySchema.parse(policy)); }
  private aiAttempts = new Map<string, AiAttempt>();
  async beginAiAttempt(attempt: AiAttempt) {
    if (this.aiAttempts.has(attempt.id)) throw new Error("Duplicate AI attempt");
    if (attempt.outcome !== "pending") throw new Error("New AI attempt must be pending");
    const now = new Date();
    if (attempt.mode === "live" && (this.aiControl.suspended || (attempt.controlRevision !== undefined && attempt.controlRevision !== this.aiControl.revision))) throw new BudgetError("AI_BUDGET_SUSPENDED", "Paid AI requests are suspended or authorization predates emergency control.");
    const quote = attempt.mode === "live" ? evaluateBudget(this.budgetPolicy, [...this.aiAttempts.values()], attempt, now) : undefined;
    if (attempt.authorizedPolicyHash && (fingerprint(this.budgetPolicy) !== attempt.authorizedPolicyHash || !quote || quote.ceilingMicros > attempt.authorizedCeilingMicros!)) throw new ConfirmationError("Pricing changed after confirmation.");
    this.aiAttempts.set(attempt.id, structuredClone({ ...attempt, ...quote, startedAt: now.toISOString() }));
  }
  async finishAiAttempt(id: string, result: AiAttemptResult) {
    const prior = this.aiAttempts.get(id);
    if (!prior) throw new Error("AI attempt not found");
    if (prior.outcome !== "pending") {
      if (sameSettlement(prior, result)) return;
      throw new Error("Conflicting AI attempt settlement");
    }
    this.aiAttempts.set(id, structuredClone({ ...prior, ...result }));
  }
  async listAiAttempts(since: Date) { return [...this.aiAttempts.values()].filter(a => new Date(a.startedAt) >= since).map(a => structuredClone(a)); }
  private usage: Array<{ kind: string; at: Date }> = [];

  constructor(private readonly leaseMs = JOB_LEASE_MS, private readonly now = Date.now) {}

  async init() {}

  async listBuilds() {
    return [...this.builds.values()].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  }
  async getBuild(id: number) { return this.builds.get(id) ?? null; }
  async createBuild(name: string, config: BuildConfig) {
    const now = new Date();
    const row = { id: this.seq++, name, config, createdAt: now, updatedAt: now };
    this.builds.set(row.id, row);
    return row;
  }
  async updateBuild(id: number, patch: { name?: string; config?: BuildConfig }) {
    const row = this.builds.get(id);
    if (!row) return null;
    const next = { ...row, ...patch, updatedAt: new Date() };
    this.builds.set(id, next);
    return next;
  }
  async deleteBuild(id: number) {
    const existed = this.builds.delete(id);
    for (const set of [...this.sets.values()].filter(s => s.buildId === id)) this.dropSet(set.id);
    this.specs.delete(id);
    this.jobs.delete(id);
    return existed;
  }
  async withBuildLock<T>(buildId: number, work: () => Promise<T>): Promise<T> {
    if (this.buildLocks.has(buildId)) throw new BuildLockBusyError();
    this.buildLocks.add(buildId);
    try { return await work(); }
    finally { this.buildLocks.delete(buildId); }
  }
  async getJob(buildId: number) {
    const job = this.jobs.get(buildId);
    return job ? structuredClone(job.snapshot) : null;
  }
  async claimJob(buildId: number, owner: string, job: JobDto) {
    if (!this.builds.has(buildId)) throw new Error("Build not found.");
    const current = this.jobs.get(buildId);
    if (current && !current.snapshot.done) return false;
    this.jobs.set(buildId, { owner, snapshot: structuredClone(job), expiresAt: this.now() + this.leaseMs });
    return true;
  }
  async saveJob(buildId: number, owner: string, job: JobDto) {
    const current = this.jobs.get(buildId);
    if (!current || current.owner !== owner || current.snapshot.done || current.expiresAt <= this.now()) return false;
    this.jobs.set(buildId, { ...current, snapshot: structuredClone(job) });
    return true;
  }
  async renewJob(buildId: number, owner: string) {
    const current = this.jobs.get(buildId);
    if (!current || current.owner !== owner || current.snapshot.done || current.expiresAt <= this.now()) return false;
    current.expiresAt = this.now() + this.leaseMs;
    return true;
  }
  async recoverExpiredJobs(buildId?: number) {
    let count = 0;
    for (const [id, current] of this.jobs) {
      if ((buildId === undefined || id === buildId) && !current.snapshot.done &&
          current.expiresAt <= this.now() && !this.ownedWrites.has(id) && !this.buildLocks.has(id)) {
        this.jobs.set(id, { ...current, owner: null, snapshot: interrupted(current.snapshot) });
        count++;
      }
    }
    return count;
  }
  async withOwnedJob<T>(buildId: number, owner: string, work: () => Promise<T>): Promise<T> {
    const current = this.jobs.get(buildId);
    if (!current || current.owner !== owner || current.snapshot.done || current.expiresAt <= this.now()) {
      throw new JobOwnershipLostError();
    }
    // MemoryStore's output operations synchronously mutate their maps before returning.
    this.ownedWrites.add(buildId);
    try { return await work(); }
    finally { this.ownedWrites.delete(buildId); }
  }
  async listFavoriteVehicles() {
    return [...this.favoriteVehicles.values()].sort((a, b) =>
      `${a.groupName ?? "Favorites"} ${a.make} ${a.model} ${a.year} ${a.trim ?? ""}`.localeCompare(`${b.groupName ?? "Favorites"} ${b.make} ${b.model} ${b.year} ${b.trim ?? ""}`),
    );
  }
  async listFavoriteGroups() {
    return [...this.favoriteGroups.values()].sort((a, b) => a.localeCompare(b));
  }
  async createFavoriteGroup(name: string) {
    const normalizedName = name.trim();
    const key = normalizedName.toLocaleLowerCase();
    const existing = this.favoriteGroups.get(key);
    if (existing) return existing;
    this.favoriteGroups.set(key, normalizedName);
    return normalizedName;
  }
  async saveFavoriteVehicle(favorite: FavoriteVehicle) {
    const saved = { ...favorite, groupName: favorite.groupName ?? "Favorites" };
    this.favoriteVehicles.set(favoriteVehicleKey(saved), saved);
    return saved;
  }
  async deleteFavoriteVehicle(favorite: FavoriteVehicle) {
    const key = favoriteVehicleKey(favorite);
    const existing = this.favoriteVehicles.get(key);
    if (!existing || (existing.groupName ?? "Favorites") !== (favorite.groupName ?? "Favorites")) return false;
    return this.favoriteVehicles.delete(key);
  }
  async importFavoriteBundle(groups: string[], favorites: FavoriteVehicle[]) {
    for (const name of groups) await this.createFavoriteGroup(name);
    for (const favorite of favorites) await this.saveFavoriteVehicle(favorite);
    return { importedCount: favorites.length, groups: await this.listFavoriteGroups(), favorites: await this.listFavoriteVehicles() };
  }
  private dropSet(setId: number) {
    this.sets.delete(setId);
    this.drawings = this.drawings.filter(d => d.setId !== setId);
    this.renders = this.renders.filter(r => r.setId !== setId);
  }
  async createDrawingSet(buildId: number, configSignature: string) {
    for (const set of [...this.sets.values()].filter(s => s.buildId === buildId)) this.dropSet(set.id);
    const row: DrawingSetRow = {
      id: this.seq++, buildId, configSignature, status: "draft", notes: null, approvedAt: null, createdAt: new Date(),
    };
    this.sets.set(row.id, row);
    return row;
  }
  async getDrawingSet(buildId: number) {
    return [...this.sets.values()].find(s => s.buildId === buildId) ?? null;
  }
  async updateDrawingSet(setId: number, patch: Partial<Pick<DrawingSetRow, "status" | "notes" | "approvedAt">>) {
    const row = this.sets.get(setId);
    if (row) this.sets.set(setId, { ...row, ...patch });
  }
  async putDrawing(setId: number, view: DrawingKey, image: { data: Buffer; mime: string }) {
    const existing = this.drawings.find(d => d.setId === setId && d.view === view);
    const row: DrawingRow = { setId, view, revision: (existing?.revision ?? 0) + 1, ...image, updatedAt: new Date() };
    this.drawings = [...this.drawings.filter(d => d !== existing), row];
    return row;
  }
  async listDrawings(setId: number) { return this.drawings.filter(d => d.setId === setId); }
  async getDrawing(setId: number, view: DrawingKey) {
    return this.drawings.find(d => d.setId === setId && d.view === view) ?? null;
  }
  async addRender(buildId: number, setId: number, angle: RenderAngle, image: { data: Buffer; mime: string }) {
    const row: RenderRow = { id: this.seq++, buildId, setId, angle, ...image, createdAt: new Date() };
    this.renders.push(row);
    return row;
  }
  async latestRenders(buildId: number, setId: number) {
    const latest = new Map<RenderAngle, RenderRow>();
    for (const row of this.renders) {
      if (row.buildId === buildId && row.setId === setId) latest.set(row.angle, row);
    }
    return [...latest.values()];
  }
  async getRender(id: number) { return this.renders.find(r => r.id === id) ?? null; }
  async getPartSpecs(buildId: number) { return this.specs.get(buildId) ?? null; }
  async putPartSpecs(buildId: number, cache: PartSpecCache) { this.specs.set(buildId, cache); }
  async recordUsage(kind: "drawing" | "render" | "spec" | "research") { this.usage.push({ kind, at: new Date() }); }
  async imagesSince(since: Date) {
    return this.usage.filter(u => (u.kind === "drawing" || u.kind === "render") && u.at >= since).length;
  }
}

// ─── Postgres (Replit) ──────────────────────────────────────────────────────

const SCHEMA = `
CREATE TABLE IF NOT EXISTS builds (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  config JSONB NOT NULL,
  part_specs JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS generation_jobs (
  build_id INTEGER PRIMARY KEY REFERENCES builds(id) ON DELETE CASCADE,
  snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE generation_jobs ADD COLUMN IF NOT EXISTS owner_token TEXT;
ALTER TABLE generation_jobs ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS generation_jobs_expiry_idx ON generation_jobs (lease_expires_at) WHERE snapshot->>'done' = 'false';
CREATE TABLE IF NOT EXISTS drawing_sets (
  id SERIAL PRIMARY KEY,
  build_id INTEGER NOT NULL UNIQUE REFERENCES builds(id) ON DELETE CASCADE,
  config_signature TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved')),
  notes TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS drawings (
  set_id INTEGER NOT NULL REFERENCES drawing_sets(id) ON DELETE CASCADE,
  view TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  data BYTEA NOT NULL,
  mime TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (set_id, view)
);
CREATE TABLE IF NOT EXISTS renders (
  id SERIAL PRIMARY KEY,
  build_id INTEGER NOT NULL REFERENCES builds(id) ON DELETE CASCADE,
  set_id INTEGER NOT NULL REFERENCES drawing_sets(id) ON DELETE CASCADE,
  angle TEXT NOT NULL,
  data BYTEA NOT NULL,
  mime TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS renders_build_set_idx ON renders (build_id, set_id, angle, created_at DESC);
CREATE TABLE IF NOT EXISTS ai_control (
  id INTEGER PRIMARY KEY CHECK (id=1),
  suspended BOOLEAN NOT NULL DEFAULT false,
  revision INTEGER NOT NULL DEFAULT 0,
  changed_at TIMESTAMPTZ
);
INSERT INTO ai_control(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS ai_control_events (
  revision INTEGER PRIMARY KEY,
  suspended BOOLEAN NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL,
  reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_cost_quotes (
  id UUID PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  snapshot JSONB NOT NULL,
  consumed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ai_cost_quotes_expiry_idx ON ai_cost_quotes(expires_at);
CREATE TABLE IF NOT EXISTS ai_budget_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  policy JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ai_attempts (
  id UUID PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL,
  snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object')
);
CREATE INDEX IF NOT EXISTS ai_attempts_started_idx ON ai_attempts (started_at);
CREATE TABLE IF NOT EXISTS ai_usage (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS favorite_groups (
  name TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS favorite_groups_name_ci_idx ON favorite_groups (lower(name));
INSERT INTO favorite_groups (name) VALUES ('Favorites') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS favorite_vehicles (
  make TEXT NOT NULL,
  model TEXT NOT NULL,
  year INTEGER NOT NULL,
  trim TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT 'Favorites',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (make, model, year, trim)
);
ALTER TABLE favorite_vehicles ADD COLUMN IF NOT EXISTS group_name TEXT NOT NULL DEFAULT 'Favorites';
`;

type Row = Record<string, any>;
const build = (r: Row): BuildRow => ({ id: r.id, name: r.name, config: r.config, createdAt: r.created_at, updatedAt: r.updated_at });
const set = (r: Row): DrawingSetRow => ({
  id: r.id, buildId: r.build_id, configSignature: r.config_signature, status: r.status,
  notes: r.notes, approvedAt: r.approved_at, createdAt: r.created_at,
});
const drawing = (r: Row): DrawingRow => ({
  setId: r.set_id, view: r.view, revision: r.revision, data: r.data ?? Buffer.alloc(0), mime: r.mime, updatedAt: r.updated_at,
});
const render = (r: Row): RenderRow => ({
  id: r.id, buildId: r.build_id, setId: r.set_id, angle: r.angle, data: r.data ?? Buffer.alloc(0), mime: r.mime, createdAt: r.created_at,
});
const favoriteVehicle = (r: Row): FavoriteVehicle => ({
  make: r.make,
  model: r.model,
  year: r.year,
  ...(r.trim ? { trim: r.trim } : {}),
  groupName: r.group_name ?? "Favorites",
});
function sameSettlement(prior: AiAttempt, result: AiAttemptResult) {
  return prior.outcome === result.outcome && prior.finishedAt === result.finishedAt &&
    prior.inputTokens === result.inputTokens && prior.outputTokens === result.outputTokens &&
    prior.webSearchCalls === result.webSearchCalls && prior.errorCode === result.errorCode;
}
const BUDGET_LOCK_KEY = "187440721002";
export class PostgresStore implements Store {
  readonly kind = "postgres" as const;
  private pool: pg.Pool;
  private lockPool: pg.Pool;
  private ownedClient = new AsyncLocalStorage<pg.PoolClient>();

  constructor(connectionString: string, private readonly leaseMs = JOB_LEASE_MS) {
    this.pool = new pg.Pool({ connectionString, max: 5 });
    this.lockPool = new pg.Pool({ connectionString, max: 5 });
    this.lockPool.on("error", error => console.error("[db] idle lock client error", error));
    this.pool.on("error", error => console.error("[db] idle client error", error));
  }

  private async q(sql: string, params: unknown[] = []): Promise<Row[]> {
    return (await (this.ownedClient.getStore() ?? this.pool).query(sql, params)).rows;
  }

  async init() {
    // Serialize schema initialization across processes, including cold starts.
    // This single bigint advisory key is separate from the two-int build locks.
    const client = await this.pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1::bigint)", ["187440721001"]);
      await client.query(SCHEMA);
      await client.query("COMMIT");
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { broken = true; }
      throw error;
    } finally {
      client.release(broken);
    }
  }
  async close() { await Promise.all([this.pool.end(), this.lockPool.end()]); }

  async withBuildLock<T>(buildId: number, work: () => Promise<T>): Promise<T> {
    // Separate pool so concurrent admissions cannot exhaust the pool used by work().
    // Transaction-scoped advisory locks release on rollback or connection loss.
    const client = await this.lockPool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query("SELECT pg_try_advisory_xact_lock(187440721, $1::integer) AS acquired", [buildId]);
      if (!rows[0]?.acquired) throw new BuildLockBusyError();
      const result = await work();
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { broken = true; }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  async getJob(buildId: number): Promise<JobDto | null> {
    const [row] = await this.q("SELECT snapshot FROM generation_jobs WHERE build_id = $1", [buildId]);
    return row ? row.snapshot as JobDto : null;
  }
  async claimJob(buildId: number, owner: string, job: JobDto): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO generation_jobs (build_id, owner_token, snapshot, lease_expires_at)
       VALUES ($1, $2, $3, clock_timestamp() + $4::integer * interval '1 millisecond')
       ON CONFLICT (build_id) DO UPDATE SET owner_token = EXCLUDED.owner_token, snapshot = EXCLUDED.snapshot,
         lease_expires_at = EXCLUDED.lease_expires_at, updated_at = now()
       WHERE generation_jobs.snapshot->>'done' = 'true'`,
      [buildId, owner, job, this.leaseMs],
    );
    return result.rowCount === 1;
  }
  async saveJob(buildId: number, owner: string, job: JobDto): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE generation_jobs SET snapshot = $3, updated_at = now()
       WHERE build_id = $1 AND owner_token = $2 AND snapshot->>'done' = 'false'
         AND lease_expires_at > clock_timestamp()`,
      [buildId, owner, job],
    );
    return result.rowCount === 1;
  }
  async renewJob(buildId: number, owner: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE generation_jobs SET lease_expires_at = clock_timestamp() + $3::integer * interval '1 millisecond'
       WHERE build_id = $1 AND owner_token = $2 AND snapshot->>'done' = 'false'
         AND lease_expires_at > clock_timestamp()`, [buildId, owner, this.leaseMs],
    );
    return result.rowCount === 1;
  }
  async recoverExpiredJobs(buildId?: number): Promise<number> {
    const candidates = await this.q(
      `SELECT build_id FROM generation_jobs WHERE snapshot->>'done' = 'false'
       AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
       AND ($1::integer IS NULL OR build_id = $1) ORDER BY build_id LIMIT 100`, [buildId ?? null],
    );
    let count = 0;
    for (const row of candidates) {
      try {
        count += await this.withBuildLock(row.build_id, async () => {
          const result = await this.pool.query(
            `UPDATE generation_jobs SET owner_token = NULL, lease_expires_at = NULL, updated_at = now(),
               snapshot = snapshot || jsonb_build_object('done', true, 'pending', '[]'::jsonb,
                 'failed', (snapshot->'failed') || COALESCE((SELECT jsonb_agg(jsonb_build_object('item', item, 'error', $2::text))
                   FROM jsonb_array_elements_text(snapshot->'pending') AS items(item)), '[]'::jsonb))
             WHERE build_id = $1 AND snapshot->>'done' = 'false'
               AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())`,
            [row.build_id, INTERRUPTED_MESSAGE],
          );
          return result.rowCount ?? 0;
        });
      } catch (error) {
        if (!(error instanceof BuildLockBusyError)) throw error;
      }
    }
    return count;
  }
  // Only short database operations, never external provider calls.
  async withOwnedJob<T>(buildId: number, owner: string, work: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT build_id FROM generation_jobs WHERE build_id = $1 AND owner_token = $2
         AND snapshot->>'done' = 'false' AND lease_expires_at > clock_timestamp() FOR UPDATE`, [buildId, owner],
      );
      if (!rows.length) throw new JobOwnershipLostError();
      const result = await this.ownedClient.run(client, work);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { broken = true; }
      throw error;
    } finally { client.release(broken); }
  }

  async listBuilds() { return (await this.q("SELECT id, name, config, created_at, updated_at FROM builds ORDER BY updated_at DESC")).map(build); }
  async getBuild(id: number) {
    const [row] = await this.q("SELECT id, name, config, created_at, updated_at FROM builds WHERE id = $1", [id]);
    return row ? build(row) : null;
  }
  async createBuild(name: string, config: BuildConfig) {
    const [row] = await this.q("INSERT INTO builds (name, config) VALUES ($1, $2) RETURNING *", [name, config]);
    return build(row);
  }
  async updateBuild(id: number, patch: { name?: string; config?: BuildConfig }) {
    const [row] = await this.q(
      `UPDATE builds SET name = COALESCE($2, name), config = COALESCE($3, config), updated_at = now()
       WHERE id = $1 RETURNING *`,
      [id, patch.name ?? null, patch.config ?? null],
    );
    return row ? build(row) : null;
  }
  async deleteBuild(id: number) {
    return (await this.pool.query("DELETE FROM builds WHERE id = $1", [id])).rowCount === 1;
  }
  async listFavoriteGroups() {
    return (await this.q("SELECT name FROM favorite_groups ORDER BY name")).map(row => row.name as string);
  }
  async createFavoriteGroup(name: string) {
    await this.q("INSERT INTO favorite_groups (name) VALUES ($1) ON CONFLICT DO NOTHING", [name.trim()]);
    const [row] = await this.q("SELECT name FROM favorite_groups WHERE lower(name) = lower($1)", [name.trim()]);
    if (!row) throw new Error("Unable to save favorite group.");
    return row.name as string;
  }
  async listFavoriteVehicles() {
    return (await this.q("SELECT make, model, year, trim, group_name FROM favorite_vehicles ORDER BY group_name, make, model, year, trim"))
      .map(favoriteVehicle);
  }
  async saveFavoriteVehicle(favorite: FavoriteVehicle) {
    const [row] = await this.q(
      `INSERT INTO favorite_vehicles (make, model, year, trim, group_name) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (make, model, year, trim) DO UPDATE SET group_name = EXCLUDED.group_name
       RETURNING make, model, year, trim, group_name`,
      [favorite.make, favorite.model, favorite.year, favorite.trim ?? "", favorite.groupName ?? "Favorites"],
    );
    return favoriteVehicle(row);
  }
  async deleteFavoriteVehicle(favorite: FavoriteVehicle) {
    const rows = await this.q(
      "DELETE FROM favorite_vehicles WHERE make = $1 AND model = $2 AND year = $3 AND trim = $4 AND group_name = $5 RETURNING make",
      [favorite.make, favorite.model, favorite.year, favorite.trim ?? "", favorite.groupName ?? "Favorites"],
    );
    return rows.length > 0;
  }
  async importFavoriteBundle(groups: string[], favorites: FavoriteVehicle[]): Promise<FavoriteVehicleImportResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const canonicalGroups = new Map<string, string>();
      for (const name of groups) {
        await client.query("INSERT INTO favorite_groups (name) VALUES ($1) ON CONFLICT DO NOTHING", [name]);
        const { rows } = await client.query("SELECT name FROM favorite_groups WHERE lower(name) = lower($1)", [name]);
        if (!rows[0]) throw new Error("Unable to save favorite group.");
        canonicalGroups.set(name.toLocaleLowerCase(), rows[0].name as string);
      }
      for (const favorite of favorites) {
        const groupName = canonicalGroups.get((favorite.groupName ?? "Favorites").toLocaleLowerCase());
        if (!groupName) throw new Error("Unable to resolve imported favorite group.");
        await client.query(
          `INSERT INTO favorite_vehicles (make, model, year, trim, group_name) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (make, model, year, trim) DO UPDATE SET group_name = EXCLUDED.group_name`,
          [favorite.make, favorite.model, favorite.year, favorite.trim ?? "", groupName],
        );
      }
      const [groupRows, favoriteRows] = await Promise.all([
        client.query("SELECT name FROM favorite_groups ORDER BY name"),
        client.query("SELECT make, model, year, trim, group_name FROM favorite_vehicles ORDER BY group_name, make, model, year, trim"),
      ]);
      await client.query("COMMIT");
      return {
        importedCount: favorites.length,
        groups: groupRows.rows.map(row => row.name as string),
        favorites: favoriteRows.rows.map(favoriteVehicle),
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  async createDrawingSet(buildId: number, configSignature: string) {
    const owned = this.ownedClient.getStore();
    if (owned) {
      await owned.query("DELETE FROM drawing_sets WHERE build_id = $1", [buildId]);
      const { rows } = await owned.query(
        "INSERT INTO drawing_sets (build_id, config_signature) VALUES ($1, $2) RETURNING *", [buildId, configSignature]);
      return set(rows[0]);
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM drawing_sets WHERE build_id = $1", [buildId]);
      const { rows } = await client.query(
        "INSERT INTO drawing_sets (build_id, config_signature) VALUES ($1, $2) RETURNING *", [buildId, configSignature]);
      await client.query("COMMIT");
      return set(rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async getDrawingSet(buildId: number) {
    const [row] = await this.q("SELECT * FROM drawing_sets WHERE build_id = $1", [buildId]);
    return row ? set(row) : null;
  }
  async updateDrawingSet(setId: number, patch: Partial<Pick<DrawingSetRow, "status" | "notes" | "approvedAt">>) {
    await this.q(
      `UPDATE drawing_sets SET
         status = CASE WHEN $2::boolean THEN $3 ELSE status END,
         notes = CASE WHEN $4::boolean THEN $5 ELSE notes END,
         approved_at = CASE WHEN $6::boolean THEN $7::timestamptz ELSE approved_at END
       WHERE id = $1`,
      [setId, "status" in patch, patch.status ?? null, "notes" in patch, patch.notes ?? null, "approvedAt" in patch, patch.approvedAt ?? null],
    );
  }
  async putDrawing(setId: number, view: DrawingKey, image: { data: Buffer; mime: string }) {
    const [row] = await this.q(
      `INSERT INTO drawings (set_id, view, data, mime) VALUES ($1, $2, $3, $4)
       ON CONFLICT (set_id, view) DO UPDATE SET data = EXCLUDED.data, mime = EXCLUDED.mime,
         revision = drawings.revision + 1, updated_at = now()
       RETURNING *`,
      [setId, view, image.data, image.mime],
    );
    return drawing(row);
  }
  async listDrawings(setId: number, withData = false) {
    const cols = withData ? "*" : "set_id, view, revision, mime, updated_at";
    return (await this.q(`SELECT ${cols} FROM drawings WHERE set_id = $1`, [setId])).map(drawing);
  }
  async getDrawing(setId: number, view: DrawingKey) {
    const [row] = await this.q("SELECT * FROM drawings WHERE set_id = $1 AND view = $2", [setId, view]);
    return row ? drawing(row) : null;
  }
  async addRender(buildId: number, setId: number, angle: RenderAngle, image: { data: Buffer; mime: string }) {
    const [row] = await this.q(
      "INSERT INTO renders (build_id, set_id, angle, data, mime) VALUES ($1, $2, $3, $4, $5) RETURNING *",
      [buildId, setId, angle, image.data, image.mime],
    );
    return render(row);
  }
  async latestRenders(buildId: number, setId: number, withData = false) {
    const cols = withData ? "*" : "id, build_id, set_id, angle, mime, created_at";
    return (await this.q(
      `SELECT DISTINCT ON (angle) ${cols} FROM renders WHERE build_id = $1 AND set_id = $2
       ORDER BY angle, created_at DESC, id DESC`, [buildId, setId])).map(render);
  }
  async getRender(id: number) {
    const [row] = await this.q("SELECT * FROM renders WHERE id = $1", [id]);
    return row ? render(row) : null;
  }
  async getPartSpecs(buildId: number) {
    const [row] = await this.q("SELECT part_specs FROM builds WHERE id = $1", [buildId]);
    return (row?.part_specs as PartSpecCache | null) ?? null;
  }
  async putPartSpecs(buildId: number, cache: PartSpecCache) {
    await this.q("UPDATE builds SET part_specs = $2 WHERE id = $1", [buildId, cache]);
  }
  private controlFromRow(row: { suspended: boolean; revision: number; changed_at: Date | null }): AiControl {
    if (!row || typeof row.suspended !== "boolean" || !Number.isSafeInteger(row.revision) || row.revision < 0 || (row.changed_at !== null && !(row.changed_at instanceof Date))) throw new Error("Emergency control unavailable");
    return { suspended: row.suspended, revision: row.revision, changedAt: row.changed_at?.toISOString() ?? null };
  }
  async getAiControl() {
    const [row] = await this.q("SELECT suspended, revision, changed_at FROM ai_control WHERE id=1");
    return this.controlFromRow({ suspended: row?.suspended, revision: row?.revision, changed_at: row?.changed_at });
  }
  async listAiControlEvents(): Promise<AiControlEvent[]> {
    const rows = await this.q("SELECT suspended, revision, changed_at, reason FROM ai_control_events ORDER BY revision DESC LIMIT 100");
    return rows.map(row => ({ ...this.controlFromRow({ suspended: row.suspended, revision: row.revision, changed_at: row.changed_at }), reason: row.reason }));
  }
  async changeAiControl(suspended: boolean, expectedRevision: number, reason: string) {
    return this.budgetTransaction(async client => {
      const { rows } = await client.query("UPDATE ai_control SET suspended=$1, revision=revision+1, changed_at=clock_timestamp() WHERE id=1 AND revision=$2 AND suspended<>$1 RETURNING suspended,revision,changed_at", [suspended,expectedRevision]);
      if (!rows.length) throw new ConfirmationError("Emergency control changed; refresh before trying again.");
      const control = this.controlFromRow(rows[0]);
      await client.query("INSERT INTO ai_control_events(revision,suspended,changed_at,reason) VALUES($1,$2,$3,$4)", [control.revision, suspended, control.changedAt, reason]);
      await client.query("DELETE FROM ai_cost_quotes");
      return control;
    });
  }
  async saveCostQuote(quote: CostQuote) {
    await this.budgetTransaction(async client => {
      await client.query("DELETE FROM ai_cost_quotes WHERE expires_at <= clock_timestamp()");
      await client.query("INSERT INTO ai_cost_quotes(id, expires_at, snapshot) VALUES ($1,$2,$3::jsonb)", [quote.id, quote.expiresAt, JSON.stringify(quote)]);
    });
  }
  async consumeCostQuote(id: string, scope: string, policyHash: string): Promise<CostQuote | null> {
    return this.budgetTransaction(async client => {
      const { rows } = await client.query("SELECT snapshot FROM ai_cost_quotes WHERE id=$1 AND consumed_at IS NULL AND expires_at > clock_timestamp() FOR UPDATE", [id]);
      const q = rows[0]?.snapshot as CostQuote | undefined;
      if (!q || q.fingerprint !== scope || q.policyHash !== policyHash) return null;
      const { rows: controls } = await client.query("SELECT suspended, revision, changed_at FROM ai_control WHERE id=1");
      const control = this.controlFromRow(controls[0]);
      if (q.mode === "live" && (control.suspended || q.controlRevision !== control.revision)) return null;
      const { rows: policies } = await client.query("SELECT policy FROM ai_budget_policy WHERE id=1");
      if (fingerprint(q.mode === "live" ? policies[0]?.policy ?? null : null) !== policyHash) return null;
      await client.query("UPDATE ai_cost_quotes SET consumed_at=clock_timestamp() WHERE id=$1", [id]);
      return q;
    });
  }
  async getBudgetPolicy(): Promise<BudgetPolicy | null> {
    const [row] = await this.q("SELECT policy FROM ai_budget_policy WHERE id = 1");
    return row ? BudgetPolicySchema.parse(row.policy) : null;
  }
  private async budgetTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [BUDGET_LOCK_KEY]);
      const value = await work(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { broken = true; }
      throw error;
    } finally { client.release(broken); }
  }
  async setBudgetPolicy(policy: BudgetPolicy) {
    const validated = BudgetPolicySchema.parse(policy);
    await this.budgetTransaction(async client => {
      await client.query("INSERT INTO ai_budget_policy (id, policy) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET policy = EXCLUDED.policy, updated_at = now()", [JSON.stringify(validated)]);
    });
  }
  async beginAiAttempt(attempt: AiAttempt) {
    try {
      if (attempt.outcome !== "pending") throw new Error("New AI attempt must be pending");
      await this.budgetTransaction(async client => {
        const { rows: clock } = await client.query("SELECT clock_timestamp() AS now");
        const now = new Date(clock[0].now);
        let quote;
        if (attempt.mode === "live") {
          const { rows: controls } = await client.query("SELECT suspended, revision, changed_at FROM ai_control WHERE id=1");
          const control = this.controlFromRow(controls[0]);
          if (control.suspended || (attempt.controlRevision !== undefined && attempt.controlRevision !== control.revision)) throw new BudgetError("AI_BUDGET_SUSPENDED", "Paid AI requests are suspended or authorization predates emergency control.");
          const { rows: policies } = await client.query("SELECT policy FROM ai_budget_policy WHERE id = 1");
          const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
          const { rows } = await client.query("SELECT snapshot FROM ai_attempts WHERE started_at >= $1 OR snapshot->>'outcome' IN ('pending', 'uncertain')", [month]);
          quote = evaluateBudget(policies[0]?.policy ?? null, rows.map(row => row.snapshot as AiAttempt), attempt, now);
          if (attempt.authorizedPolicyHash && (fingerprint(policies[0]?.policy ?? null) !== attempt.authorizedPolicyHash || quote.ceilingMicros > attempt.authorizedCeilingMicros!)) throw new ConfirmationError("Pricing changed after confirmation.");
        }
        const reserved = { ...attempt, ...quote, startedAt: now.toISOString() };
        await client.query("INSERT INTO ai_attempts (id, started_at, snapshot) VALUES ($1, $2, $3::jsonb)", [reserved.id, reserved.startedAt, JSON.stringify(reserved)]);
      });
    } catch (error) {
      if (error instanceof BudgetError || error instanceof ConfirmationError || attempt.mode === "mock") throw error;
      throw new BudgetError("AI_BUDGET_UNAVAILABLE", "AI budget reservation could not be confirmed.");
    }
  }
  async finishAiAttempt(id: string, result: AiAttemptResult) {
    await this.budgetTransaction(async client => {
      const { rows } = await client.query("SELECT snapshot FROM ai_attempts WHERE id = $1 FOR UPDATE", [id]);
      if (!rows.length) throw new Error("AI attempt not found");
      const prior = rows[0].snapshot as AiAttempt;
      if (prior.outcome !== "pending") {
        if (sameSettlement(prior, result)) return;
        throw new Error("Conflicting AI attempt settlement");
      }
      await client.query("UPDATE ai_attempts SET snapshot = snapshot || $2::jsonb WHERE id = $1", [id, JSON.stringify(result)]);
    });
  }
  async listAiAttempts(since: Date): Promise<AiAttempt[]> {
    const rows = await this.q("SELECT snapshot FROM ai_attempts WHERE started_at >= $1 ORDER BY started_at, id", [since]);
    return rows.map(row => row.snapshot as AiAttempt);
  }
  async recordUsage(kind: "drawing" | "render" | "spec" | "research", inputTokens: number, outputTokens: number) {
    await this.q("INSERT INTO ai_usage (kind, input_tokens, output_tokens) VALUES ($1, $2, $3)", [kind, inputTokens, outputTokens]);
  }
  async imagesSince(since: Date) {
    const [row] = await this.q("SELECT count(*)::int AS n FROM ai_usage WHERE kind IN ('drawing', 'render') AND created_at >= $1", [since]);
    return row?.n ?? 0;
  }
}

export function createStore(databaseUrl: string | null): Store {
  return databaseUrl ? new PostgresStore(databaseUrl) : new MemoryStore();
}
