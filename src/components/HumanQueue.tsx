import { useState } from "react";
import { Users, CheckCircle2 } from "lucide-react";
import type { Ticket, Reply, KbArticle, TriageRecord } from "@/lib/supabase";
import { DEPT_COLORS, FRUSTRATION_EMOJI } from "@/lib/supabase";
import type { RoutingPolicy } from "@/lib/routing";
import { approveReply, resolveTicket, invokeFn, processTicket } from "@/lib/workflow";

interface Props {
  mock: boolean;
  policy: RoutingPolicy;
  tickets: Ticket[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  triage: Record<string, TriageRecord>;
  replies: Record<string, Reply>;
  kb: KbArticle[];
  onRefresh: () => void;
}

export default function HumanQueue({ tickets, selectedId, onSelect, triage, replies, mock, policy, onRefresh }: Props) {
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function decide(t:Ticket) {
    setBusy(true);
    setError("");
    try {
      if (t.status==="open") {
        const result=await processTicket(t,policy,mock);
        if(result.error) setError("Processing paused. Verify the provider and available articles.");
      } else if(t.status==="approved") await resolveTicket(t.id);
      else if (!replies[t.id]) {
        if(t.route==="human" && !triage[t.id]?.fired_rules.some(r=>r.rule==="risk")) await resolveTicket(t.id);
        else await invokeFn("agent-reply",{action:"draft",ticket_id:t.id,mock,agent_min_confidence:policy.agentMinConfidence});
      }
      else await approveReply(t.id,replies[t.id].id);
      onRefresh();
    } catch { setError("Decision unconfirmed. Refresh and check the ticket."); }
    finally { setBusy(false); }
  }

  return (
    <div className="rounded-xl border border-amber-500/25 bg-zinc-900/50 overflow-hidden lg:h-[calc(100vh-320px)] flex flex-col">
      <div className="flex items-center gap-1.5 border-b border-zinc-800 px-4 py-3 text-sm font-medium text-amber-300">
        <Users className="h-4 w-4" />
        Human queue <span className="ml-1 text-xs text-zinc-500">({tickets.length})</span>
      </div>
      <div className="overflow-y-auto flex-1 p-2 space-y-2">
        {tickets.length === 0 && (
          <div className="px-4 py-8 text-sm text-zinc-500 text-center">
            No pending decisions.
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        {tickets.map((t) => {
          const tr = triage[t.id];
          const draft = replies[t.id];

          return (
            <div
              key={t.id}
              className={`rounded-lg border p-3 transition-colors ${
                selectedId === t.id ? "border-sky-500/40 bg-sky-500/5" : "border-zinc-800 bg-zinc-950/60"
              }`}
            >
              <button onClick={() => onSelect(t.id)} className="w-full text-left">
                <div className="flex items-center gap-2">
                  <span className={`h-2 w-2 rounded-full ${DEPT_COLORS[(t.route ?? "human")].dot}`} />
                  <span className="text-xs font-medium text-zinc-200 truncate flex-1">{t.subject}</span>
                  {tr && <span className="text-[11px]">{FRUSTRATION_EMOJI(tr.jev_response.frustration.score)}</span>}
                </div>
                {tr && tr.fired_rules.length > 0 && (
                  <ul className="mt-1.5 space-y-0.5">
                    {tr.fired_rules.map((r, i) => (
                      <li key={i} className="text-[10px] text-amber-200/80">• {r.detail}</li>
                    ))}
                  </ul>
                )}
              </button>

              {!draft ? <p className="text-amber-300 text-xs mt-2">On hold · no verified draft. Customer sees nothing.
                <button disabled={busy} onClick={()=>decide(t)} className="block mt-2 text-sky-300 underline">
                  {t.status==="open"?"Retry triage":t.route==="human" && !tr?.fired_rules.some(r=>r.rule==="risk")?"Close without reply":"Retry draft"}
                </button></p> :
                selectedId === t.id ? <>
                  <p className="mt-3 text-xs text-zinc-400">{t.status==="approved" ? "Approved · local preview only" : "Check the draft and cited policy before approval."}</p>
                  <button disabled={busy} onClick={()=>decide(t)} className="mt-3 flex gap-2 items-center bg-emerald-400 rounded text-zinc-950 text-sm font-medium px-3 py-2 disabled:opacity-50">
                    <CheckCircle2 size={16}/>{t.status==="approved" ? "Resolve" : "Approve this draft"}
                  </button>
                </> : <p className="text-xs text-sky-300 mt-2">Select to review</p>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
