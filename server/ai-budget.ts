import { z } from "zod";
import type { AiAttempt, AttemptMetadata } from "./ai-accounting";

const amount = z.number().int().min(0).max(1_000_000_000_000);
const positiveAmount = amount.min(1);
const operation = z.enum(["drawing", "render", "spec", "research"]);
const endpoint = z.enum(["images.generate", "images.edit", "chat.completions", "responses"]);
const allowance = z.object({ dailyMicros: amount, monthlyMicros: amount }).strict();
const price = z.object({
  model: z.string().trim().min(1).max(160),
  endpoint,
  // Operator-supplied conservative envelope for the entire request, including tool fees.
  maxRequestMicros: positiveAmount,
  source: z.string().trim().min(1).max(500),
  verifiedAt: z.string().datetime(),
  validUntil: z.string().datetime(),
}).strict().refine(p => Date.parse(p.validUntil) > Date.parse(p.verifiedAt), "Pricing validity must end after verification");
export const BudgetPolicySchema = z.object({
  dailyMicros: amount,
  monthlyMicros: amount,
  operations: z.object({ drawing: allowance, render: allowance, spec: allowance, research: allowance }).strict(),
  prices: z.unknown().refine(value => !Array.isArray(value) || value.length <= 100, "At most 100 prices").pipe(z.array(price).max(100)),
}).strict().superRefine((p, ctx) => {
  const keys = p.prices.map(x => JSON.stringify([x.model, x.endpoint]));
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", message: "Duplicate model/endpoint pricing" });
});
export type BudgetPolicy = z.infer<typeof BudgetPolicySchema>;
export type BudgetQuote = { ceilingMicros: number; pricingVerifiedAt: string; pricingSource: string };
export class BudgetError extends Error {
  readonly status = 503;
  constructor(readonly code: "AI_BUDGET_UNCONFIGURED" | "AI_BUDGET_EXCEEDED" | "AI_BUDGET_UNKNOWN" | "AI_BUDGET_UNAVAILABLE" | "AI_BUDGET_SUSPENDED", message: string) { super(message); }
}
export interface BudgetStore {
  getBudgetPolicy(): Promise<BudgetPolicy | null>;
  listAiAttempts(since: Date): Promise<AiAttempt[]>;
}
export function evaluateBudget(policy: BudgetPolicy | null, attempts: AiAttempt[], meta: AttemptMetadata, now: Date): BudgetQuote {
  const parsed = BudgetPolicySchema.safeParse(policy);
  if (!parsed.success) throw new BudgetError("AI_BUDGET_UNCONFIGURED", "AI spending policy is missing or invalid.");
  const p = parsed.data;
  const rate = p.prices.find(x => x.model === meta.model && x.endpoint === meta.endpoint &&
    Date.parse(x.verifiedAt) <= now.getTime() && Date.parse(x.validUntil) > now.getTime());
  if (!rate) throw new BudgetError("AI_BUDGET_UNCONFIGURED", "No current configured price envelope for this AI operation.");
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const live = attempts.filter(a => a.mode === "live" && (Date.parse(a.startedAt) >= month || (a.outcome === "pending" || a.outcome === "uncertain")));
  // A historical or ambiguous charge with no recorded ceiling is not zero.
  if (live.some(a => !Number.isSafeInteger(a.ceilingMicros) || (a.ceilingMicros ?? 0) <= 0))
    throw new BudgetError("AI_BUDGET_UNKNOWN", "Unpriced recorded usage prevents safe budget evaluation.");
  const sum = (rows: AiAttempt[]) => rows.reduce((n, a) => n + BigInt(a.ceilingMicros!), 0n);
  const today = live.filter(a => Date.parse(a.startedAt) >= day || (a.outcome === "pending" || a.outcome === "uncertain"));
  const quote = BigInt(rate.maxRequestMicros);
  const limits = p.operations[operation.parse(meta.operation)];
  const checks: [bigint, number][] = [
    [sum(today), p.dailyMicros], [sum(live), p.monthlyMicros],
    [sum(today.filter(a => a.operation === meta.operation)), limits.dailyMicros],
    [sum(live.filter(a => a.operation === meta.operation)), limits.monthlyMicros],
  ];
  if (checks.some(([used, limit]) => used + quote > BigInt(limit)))
    throw new BudgetError("AI_BUDGET_EXCEEDED", "Configured AI expenditure allowance would be exceeded.");
  return { ceilingMicros: rate.maxRequestMicros, pricingVerifiedAt: rate.verifiedAt, pricingSource: rate.source };
}
export async function checkBudget(store: BudgetStore, meta: AttemptMetadata, now = new Date()): Promise<BudgetQuote> {
  try {
    const policy = await store.getBudgetPolicy();
    const attempts = await store.listAiAttempts(new Date(0));
    return evaluateBudget(policy, attempts, meta, now);
  } catch (error) {
    if (error instanceof BudgetError) throw error;
    throw new BudgetError("AI_BUDGET_UNAVAILABLE", "AI budget data is unavailable.");
  }
}
