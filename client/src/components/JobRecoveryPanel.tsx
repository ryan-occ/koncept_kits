import { useRef, useState } from "react";
import { DRAWING_VIEW_LABELS, PART_LABELS, RENDER_ANGLE_LABELS, type BuildDto, type JobDto } from "../../../shared/types";

function label(item: string) {
  if (item.startsWith("part:")) return PART_LABELS[item.slice(5) as keyof typeof PART_LABELS] ?? item;
  return DRAWING_VIEW_LABELS[item as keyof typeof DRAWING_VIEW_LABELS] ?? RENDER_ANGLE_LABELS[item as keyof typeof RENDER_ANGLE_LABELS] ?? item;
}

export function retryEligible(build: BuildDto, job: JobDto) {
  const set = build.drawingSet;
  const retry = job.retry;
  return !!(job.done && retry && set && !set.stale && set.id === retry.setId &&
    build.configSignature === retry.signature && set.configSignature === retry.signature &&
    set.approvedAt === retry.approval && (job.kind === "renders" ? set.status === "approved" : set.status === "draft"));
}

export function JobRecoveryPanel({ build, disabled, onRetry }: {
  build: BuildDto; disabled: boolean; onRetry: (items: string[]) => Promise<unknown>;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const job = build.job;
  if (!job || (job.done && !job.failed.length)) return null;
  const eligible = retryEligible(build, job);
  const available = job.failed.filter(f => eligible && (job.retry?.counts[f.item] ?? 0) < 2);
  const chosen = selected.filter(item => available.some(f => f.item === item));
  const retry = async () => {
    if (lock.current || disabled || !chosen.length) return;
    if (!window.confirm(`Retry ${chosen.length} selected item(s)? Each new AI request may incur another charge, even if a previous outcome was uncertain. Review existing saved outputs first. Continue?`)) return;
    lock.current = true;
    setBusy(true);
    try { if (await onRetry(chosen)) setSelected([]); }
    finally { lock.current = false; setBusy(false); }
  };
  return (
    <section className="panel" aria-label="Generation recovery">
      <h2>Generation progress</h2>
      <p className="panel-intro" role="status">{job.done ? "Generation ended with unfinished or failed items." : "Generation is running on the server. You can reconnect without restarting it."} {job.pending.length} pending · {job.failed.length} failed or interrupted.</p>
      {job.pending.length > 0 && <p className="hint">Pending: {job.pending.map(label).join(", ")}</p>}
      {job.failed.length > 0 && <div className="field">
        {job.failed.map(f => {
          const remaining = Math.max(0, 2 - (job.retry?.counts[f.item] ?? 0));
          const interrupted = /interrupt|uncertain/i.test(f.error);
          return <div key={f.item} className="banner warn">
            <label className="check">
              <input type="checkbox" checked={chosen.includes(f.item)} disabled={disabled || busy || !available.some(a => a.item === f.item)}
                onChange={() => setSelected(current => current.includes(f.item) ? current.filter(item => item !== f.item) : [...current, f.item])} />
              {label(f.item)} — {interrupted ? "Interrupted / uncertain" : "Failed"}
            </label>
            <p>{f.error}</p>
            {job.retry && <span className="hint">{remaining} explicit retries remaining in this sequence</span>}
          </div>;
        })}
      </div>}
      {job.done && job.failed.length > 0 && <>
        {!eligible && <p className="hint">Selective retry is unavailable for this job or drawing set. Review saved outputs before starting a new operation.</p>}
        <button className="btn primary" disabled={disabled || busy || !chosen.length} onClick={() => void retry()}>Retry {chosen.length || ""} selected items</button>
        <p className="hint">No automatic retries. Successful unselected outputs are preserved; uncertain items may already have a saved result.</p>
      </>}
    </section>
  );
}
