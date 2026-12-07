import { useState } from "react";
import type { AiDashboard, BudgetUtilization } from "../../../shared/ai-control";
import { api } from "../api";
const usd = (v:number|null) => v === null ? "Unknown" : "$" + (v/1000000).toFixed(6);
function Meter({label,value}:{label:string;value:BudgetUtilization}) {
  return <div><strong>{label}</strong> — {usd(value.knownExposureMicros)} known exposure / {usd(value.limitMicros)} limit
    <div>Remaining: {usd(value.remainingMicros)} · {value.percent === null ? "Unknown utilization" : value.percent.toFixed(1)+"%"} · {value.warning} · {value.attempts} attempts</div>
    {value.percent !== null && <progress aria-label={label+" budget utilization"} max={100} value={Math.min(100,value.percent)}/>}
    {value.unknownAttempts > 0 && <div className="banner warn">{value.unknownAttempts} unpriced attempts prevent reliable budget calculation.</div>}
  </div>;
}
export function AiUsagePanel() {
  const [data,setData] = useState<AiDashboard|null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [open,setOpen] = useState(false);
  const [reason,setReason] = useState("");
  async function refresh() {
    setBusy(true);setError("");
    try {setData(await api.aiDashboard());}
    catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  }
  async function change() {
    if(!data || busy || !reason.trim())return;
    const suspended=!data.control.suspended;
    if(!window.confirm(suspended?"Suspend new paid AI admissions? Previously admitted requests may still incur charges.":"Resume paid AI admissions? Old authorizations remain invalid; fresh confirmation is required."))return;
    setBusy(true);setError("");
    try {await api.changeAiControl(suspended,data.control.revision,reason.trim());setReason("");setData(await api.aiDashboard());}
    catch(e){setError(e instanceof Error?e.message:String(e));setData(null);}
    finally{setBusy(false);}
  }
  return <section className="panel" aria-label="AI usage and emergency controls">
    <button className="btn" aria-expanded={open} onClick={()=>{setOpen(!open);if(!open)void refresh();}}>AI budget &amp; emergency controls</button>
    {open && <div>
      <p>Recorded conservative exposure, not actual provider charges. UTC periods include unresolved older requests. Mock attempts are separate.</p>
      <button className="btn" disabled={busy} onClick={()=>void refresh()}>Refresh usage</button>
      {error&&<div className="banner error" role="alert">{error}</div>}
      {data&&<>
        <p className={data.control.suspended?"banner warn":""} role="status">Paid AI: {data.control.suspended?"SUSPENDED":"Not suspended"} · {data.mode} mode · {data.storage} storage</p>
        <Meter label="Daily" value={data.daily}/><Meter label="Monthly" value={data.monthly}/>
        {Object.entries(data.operations).map(([op,v])=><div key={op}><h3>{op}</h3><Meter label={op+" daily"} value={v.daily}/><Meter label={op+" monthly"} value={v.monthly}/></div>)}
        <p>Mock attempts today: {data.mockAttemptsToday}. Snapshot: {new Date(data.asOf).toLocaleString()}</p>
        <label>Reason <input value={reason} maxLength={300} onChange={e=>setReason(e.target.value)}/></label>
        <button className="btn danger" disabled={busy||!reason.trim()} onClick={()=>void change()}>{data.control.suspended?"Authorize recovery":"Emergency suspend paid AI"}</button>
        <p>Suspension blocks new budget admissions. Requests already admitted may still incur charges. Recovery never replays previous requests.</p>
        <details><summary>Recent emergency audit events</summary>{data.events.map(e=><p key={e.revision}>{e.changedAt} — {e.suspended?"Suspended":"Resumed"} — {e.reason}</p>)}</details>
      </>}
    </div>}
  </section>;
}
