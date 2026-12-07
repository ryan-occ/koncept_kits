import { BudgetError, checkBudget, type BudgetStore, type BudgetQuote } from "./ai-budget";
import { randomUUID } from "node:crypto";

export type AiOperation = "drawing" | "render" | "spec" | "research";
export type AiOutcome = "pending" | "succeeded" | "failed" | "uncertain";
export interface AiAttemptResult {
  outcome: Exclude<AiOutcome, "pending">;
  finishedAt: string;
  inputTokens: number | null;
  outputTokens: number | null;
  webSearchCalls: number | null;
  errorCode: string | null;
}
export interface AiAttempt extends Partial<BudgetQuote> {
  id: string;
  operation: AiOperation;
  endpoint: "images.generate" | "images.edit" | "chat.completions" | "responses";
  mode: "live" | "mock";
  model: string;
  startedAt: string;
  outcome: AiOutcome;
  finishedAt: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  webSearchCalls: number | null;
  errorCode: string | null;
}
export interface AiLedger {
  getBudgetPolicy?: BudgetStore["getBudgetPolicy"];
  listAiAttempts?: BudgetStore["listAiAttempts"];
  beginAiAttempt(attempt: AiAttempt): Promise<void>;
  finishAiAttempt(id: string, result: AiAttemptResult): Promise<void>;
}
export type AttemptMetadata = Pick<AiAttempt, "operation" | "endpoint" | "mode" | "model">;
export interface ReportedUsage { inputTokens?: number | null; outputTokens?: number | null; webSearchCalls?: number | null }
function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
export function summarizeAttempts(attempts: AiAttempt[]) {
  const byOperation = Object.fromEntries((["drawing", "render", "spec", "research"] as const).map(operation => {
    const items = attempts.filter(a => a.operation === operation);
    return [operation, {
      attempts: items.length,
      succeeded: items.filter(a => a.outcome === "succeeded").length,
      failed: items.filter(a => a.outcome === "failed").length,
      uncertain: items.filter(a => a.outcome === "uncertain" || a.outcome === "pending").length,
      confirmedInputTokens: items.filter(a => a.mode === "live").reduce((n, a) => n + (a.inputTokens ?? 0), 0),
      confirmedOutputTokens: items.filter(a => a.mode === "live").reduce((n, a) => n + (a.outputTokens ?? 0), 0),
      unknownUsage: items.filter(a => a.mode === "live" && (a.inputTokens === null || a.outputTokens === null)).length,
      mockAttempts: items.filter(a => a.mode === "mock").length,
      confirmedWebSearchCalls: items.filter(a => a.mode === "live").reduce((n, a) => n + (a.webSearchCalls ?? 0), 0),
      pending: items.filter(a => a.outcome === "pending").length,
      confirmedChargesUsd: null,
      estimatedChargesUsd: null,
      unknownChargeAttempts: items.filter(a => a.mode === "live").length,
    }];
  }));
  return { byOperation, attempts: attempts.length, pricingStatus: "not_configured" as const };
}
/** A durable intent is required before dispatch. If finalization fails, the
 * pending record remains conservative evidence of a possible charge. */
export async function accountAttempt<T>(ledger: AiLedger | undefined, meta: AttemptMetadata, run: (report: (usage: ReportedUsage) => void) => Promise<T>): Promise<T> {
  if (meta.mode === "live" && (!ledger?.getBudgetPolicy || !ledger.listAiAttempts)) throw new BudgetError("AI_BUDGET_UNAVAILABLE", "AI budget data is unavailable.");
  if (!ledger) return run(() => {});
  const id = randomUUID();
  const now = new Date();
  const quote = meta.mode === "live" && ledger.getBudgetPolicy && ledger.listAiAttempts
    ? await checkBudget({ getBudgetPolicy: () => ledger.getBudgetPolicy!(), listAiAttempts: since => ledger.listAiAttempts!(since) }, meta, now) : undefined;
  await ledger.beginAiAttempt({ ...meta, ...quote, id, startedAt: now.toISOString(), outcome: "pending",
    finishedAt: null, inputTokens: null, outputTokens: null, webSearchCalls: null, errorCode: null });
  let usage: ReportedUsage = {};
  let result: T;
  try {
    result = await run(reported => { usage = reported; });
  } catch (error) {
    const e = error as { status?: number; code?: string };
    const knownRejection = [400, 401, 402, 403, 404, 422, 429].includes(e?.status ?? 0) ||
      ["AI_NOT_CONFIGURED", "AI_QUOTA", "AI_RATE_LIMIT", "AI_BLOCKED"].includes(e?.code ?? "");
    await ledger.finishAiAttempt(id, {
      outcome: knownRejection || usage.inputTokens != null || usage.outputTokens != null ? "failed" : "uncertain", finishedAt: new Date().toISOString(),
      inputTokens: tokenCount(usage.inputTokens), outputTokens: tokenCount(usage.outputTokens),
      webSearchCalls: tokenCount(usage.webSearchCalls), errorCode: typeof e?.code === "string" && /^AI_[A-Z_]+$/.test(e.code) ? e.code : "AI_REQUEST_FAILED",
    });
    throw error;
  }
  await ledger.finishAiAttempt(id, { outcome: "succeeded", finishedAt: new Date().toISOString(),
    inputTokens: tokenCount(usage.inputTokens), outputTokens: tokenCount(usage.outputTokens),
    webSearchCalls: tokenCount(usage.webSearchCalls), errorCode: null });
  return result;
}
