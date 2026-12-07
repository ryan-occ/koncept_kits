import type { AiControl } from "../shared/ai-control";
import { BudgetError } from "./ai-budget";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { evaluateBudget, type BudgetPolicy, type BudgetStore } from "./ai-budget";
import type { AiAttempt, AiOperation, AttemptMetadata } from "./ai-accounting";

export interface QuoteItem { operation: AiOperation; model: string; endpoints: AttemptMetadata["endpoint"][]; count: number; ceilingMicros: number }
export interface CostQuote {
  id: string;
  fingerprint: string;
  expiresAt: string;
  mode: "live" | "mock";
  policyHash: string;
  controlRevision: number;
  items: QuoteItem[];
  totalMicros: number;
  remainingDailyMicros: number | null;
  remainingMonthlyMicros: number | null;
}
export interface ConfirmationStore extends BudgetStore {
  getAiControl(): Promise<AiControl>;
  saveCostQuote(quote: CostQuote): Promise<void>;
  consumeCostQuote(id: string, fingerprint: string, policyHash: string): Promise<CostQuote | null>;
}
export class ConfirmationError extends Error {
  readonly status = 409;
  readonly code = "AI_CONFIRMATION_REQUIRED";
  constructor(message: string) { super(message); }
}
export function fingerprint(value: unknown): string {
  const normalize = (v: unknown): unknown => Array.isArray(v) ? v.map(normalize) :
    v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, normalize(x)])) : v;
  return createHash("sha256").update(JSON.stringify(normalize(value))).digest("hex");
}
export type PlannedItem = Omit<QuoteItem, "ceilingMicros">;
export async function makeCostQuote(store: ConfirmationStore, mode: CostQuote["mode"], scope: unknown, plan: PlannedItem[], now = new Date()): Promise<CostQuote> {
  if (plan.some(p => !Number.isSafeInteger(p.count) || p.count < 1 || p.count > 32 || !p.endpoints.length)) throw new ConfirmationError("Invalid request plan.");
  const control = await store.getAiControl();
  if (mode === "live" && control.suspended) throw new BudgetError("AI_BUDGET_SUSPENDED", "Paid AI requests are suspended.");
  const policy = mode === "live" ? await store.getBudgetPolicy() : null;
  const attempts = mode === "live" ? await store.listAiAttempts(new Date(0)) : [];
  const simulated = [...attempts];
  const items: QuoteItem[] = [];
  let expiry = now.getTime() + 5 * 60_000;
  for (const item of plan) {
    let ceilingMicros = 0;
    if (mode === "live") {
      for (const endpoint of item.endpoints) {
        const meta: AttemptMetadata = { mode, operation: item.operation, model: item.model, endpoint };
        const price = evaluateBudget(policy, simulated, meta, now);
        ceilingMicros = Math.max(ceilingMicros, price.ceilingMicros);
        const rate = policy!.prices.find(p => p.model === item.model && p.endpoint === endpoint)!;
        expiry = Math.min(expiry, Date.parse(rate.validUntil));
      }
      for (let i = 0; i < item.count; i++) {
        // Evaluate the most expensive possible endpoint before adding each simulated attempt.
        const endpoint = item.endpoints.find(e => policy!.prices.some(p => p.model === item.model && p.endpoint === e && p.maxRequestMicros === ceilingMicros))!;
        const meta: AttemptMetadata = { mode, operation: item.operation, model: item.model, endpoint };
        evaluateBudget(policy, simulated, meta, now);
        simulated.push({ ...meta, id: randomUUID(), startedAt: now.toISOString(), outcome: "pending", finishedAt: null, inputTokens: null, outputTokens: null, webSearchCalls: null, errorCode: null, ceilingMicros });
      }
    }
    items.push({ ...item, ceilingMicros });
  }
  const remaining = (p: BudgetPolicy, day: boolean) => {
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day ? now.getUTCDate() : 1);
    const used = attempts.filter(a => a.mode === "live" && (Date.parse(a.startedAt) >= start || a.outcome === "pending" || a.outcome === "uncertain")).reduce((n, a) => n + BigInt(a.ceilingMicros ?? 0), 0n);
    const limit = BigInt(day ? p.dailyMicros : p.monthlyMicros);
    return Number(used >= limit ? 0n : limit - used);
  };
  const quote: CostQuote = { id: randomUUID(), fingerprint: fingerprint(scope), expiresAt: new Date(expiry).toISOString(), mode, policyHash: fingerprint(policy), controlRevision: control.revision, items, totalMicros: items.reduce((n, i) => n + i.count * i.ceilingMicros, 0), remainingDailyMicros: policy ? remaining(policy, true) : null, remainingMonthlyMicros: policy ? remaining(policy, false) : null };
  await store.saveCostQuote(quote);
  return quote;
}
const context = new AsyncLocalStorage<{ quote: CostQuote; remaining: number[] }>();
export async function withCostConfirmation<T>(store: ConfirmationStore, mode: CostQuote["mode"], id: string | undefined, scope: unknown, work: () => Promise<T>): Promise<T> {
  if (mode === "mock" && !id) return work();
  if (!id) throw new ConfirmationError("Confirm a current server cost estimate before continuing.");
  if (mode === "live" && (await store.getAiControl()).suspended) throw new BudgetError("AI_BUDGET_SUSPENDED", "Paid AI requests are suspended.");
  const policyHash = fingerprint(mode === "live" ? await store.getBudgetPolicy() : null);
  const quote = await store.consumeCostQuote(id, fingerprint(scope), policyHash);
  if (!quote || quote.mode !== mode) throw new ConfirmationError("Cost estimate expired, changed or already used. Request a new estimate.");
  return context.run({ quote, remaining: quote.items.map(i => i.count) }, work);
}
export function authorizeAttempt(meta: AttemptMetadata): { quoteId: string; authorizedCeilingMicros: number; authorizedPolicyHash: string; controlRevision: number } | undefined {
  if (meta.mode === "mock") return undefined;
  const current = context.getStore();
  if (!current || current.quote.mode !== "live") throw new ConfirmationError("AI request has no confirmed cost estimate.");
  const i = current.quote.items.findIndex((item, index) => current.remaining[index] > 0 && item.operation === meta.operation && item.model === meta.model && item.endpoints.includes(meta.endpoint));
  if (i < 0) throw new ConfirmationError("AI request exceeds the confirmed request plan.");
  current.remaining[i]--;
  return { quoteId: current.quote.id, authorizedCeilingMicros: current.quote.items[i].ceilingMicros, authorizedPolicyHash: current.quote.policyHash, controlRevision: current.quote.controlRevision };
}
