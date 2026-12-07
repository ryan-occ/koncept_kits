import type { AiDashboard, BudgetUtilization } from "../shared/ai-control";
import type { AiAttempt } from "./ai-accounting";
import type { Store } from "./store";

export function utilization(attempts: AiAttempt[], since: number, limit: number | null): BudgetUtilization {
  const rows = attempts.filter(a => a.mode === "live" && (Date.parse(a.startedAt) >= since || a.outcome === "pending" || a.outcome === "uncertain"));
  const known = rows.filter(a => Number.isSafeInteger(a.ceilingMicros) && a.ceilingMicros! > 0);
  const sum = known.reduce((n,a) => n + BigInt(a.ceilingMicros!), 0n);
  const unknownAttempts = rows.length - known.length;
  const exposure = sum <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(sum) : null;
  const remaining = limit !== null && !unknownAttempts && exposure !== null ? Math.max(0, limit-exposure) : null;
  const percent = remaining === null || limit === null || exposure === null ? null : limit === 0 ? 100 : exposure/limit*100;
  const warning = unknownAttempts || exposure === null || limit === null ? "unknown" : percent! >= 100 ? "blocked" : percent! >= 90 ? "critical" : percent! >= 75 ? "warning" : "normal";
  return { limitMicros: limit, knownExposureMicros: exposure, unknownAttempts, remainingMicros: remaining, percent, warning, attempts: rows.length };
}
export async function dashboard(store: Store, mode: AiDashboard["mode"], now = new Date()): Promise<AiDashboard> {
  const [policy, attempts, control, events] = await Promise.all([store.getBudgetPolicy(), store.listAiAttempts(new Date(0)), store.getAiControl(), store.listAiControlEvents()]);
  const day = Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate());
  const month = Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),1);
  const operations = Object.fromEntries((["drawing","render","spec","research"] as const).map(op => {
    const rows = attempts.filter(a => a.operation === op);
    return [op,{ daily: utilization(rows,day,policy?.operations[op].dailyMicros ?? null), monthly: utilization(rows,month,policy?.operations[op].monthlyMicros ?? null) }];
  }));
  return { asOf: now.toISOString(), mode, storage: store.kind, control, events, daily: utilization(attempts,day,policy?.dailyMicros ?? null), monthly: utilization(attempts,month,policy?.monthlyMicros ?? null), operations, mockAttemptsToday: attempts.filter(a => a.mode === "mock" && Date.parse(a.startedAt)>=day).length, confirmedChargesUsd:null };
}
