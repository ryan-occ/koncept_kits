export interface AiControl { suspended: boolean; revision: number; changedAt: string | null }
export interface AiControlEvent extends AiControl { reason: string }
export interface BudgetUtilization { limitMicros: number | null; knownExposureMicros: number | null; unknownAttempts: number; remainingMicros: number | null; percent: number | null; warning: "normal" | "warning" | "critical" | "blocked" | "unknown"; attempts: number }
export interface AiDashboard {
  asOf: string; mode: "live" | "mock"; storage: "memory" | "postgres";
  control: AiControl; events: AiControlEvent[];
  daily: BudgetUtilization; monthly: BudgetUtilization;
  operations: Record<string, { daily: BudgetUtilization; monthly: BudgetUtilization }>;
  mockAttemptsToday: number; confirmedChargesUsd: null;
}
