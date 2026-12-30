begin;
alter table tickets add column owner_id uuid;
alter table tickets drop constraint tickets_status_check;
-- Historical rows stay unassigned. Never infer an approval or owner.
update tickets set status='escalated' where status='auto_replied';
alter table tickets add check(status in ('open','escalated','approved','resolved'));
alter table replies alter column self_confidence drop default;
alter table replies add column reviewed_by uuid;
alter table replies add column reviewed_at timestamptz;
alter table tickets add column resolved_by uuid;
alter table tickets add column resolved_at timestamptz;

drop policy anon_read_tickets on tickets;
drop policy anon_read_triage on triage;
drop policy anon_read_replies on replies;
drop policy anon_read_kb on kb_articles;
revoke all on tickets,triage,replies,kb_articles from public,anon,authenticated;
grant select on tickets,triage,replies,kb_articles to authenticated;
create function public.is_reviewer() returns boolean language sql stable security definer
set search_path='' as $$
 select exists(select from auth.users where id=auth.uid()
   and raw_app_meta_data->>'desk_role'='reviewer')
$$;
revoke all on function is_reviewer() from public,anon;
grant execute on function is_reviewer() to authenticated;
create policy owned on tickets for select to authenticated using(owner_id=auth.uid() and is_reviewer());
create policy owned on replies for select to authenticated using(exists(select from tickets t where t.id=ticket_id));
create policy owned on triage for select to authenticated using(exists(select from tickets t where t.id=ticket_id));
create policy curated on kb_articles for select to authenticated using(is_reviewer());

-- Service only. The edge verifies the bearer and supplies actor, never the caller.
create function public.review_ticket(actor uuid, target uuid, operation text, draft uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare t public.tickets; r public.replies;
begin
 if not exists(select from auth.users where id=actor and raw_app_meta_data->>'desk_role'='reviewer') then return false; end if;
 select * into t from public.tickets where id=target and owner_id=actor for update;
 if not found then return false; end if;
 if operation='resolve' and (t.status='approved' or (
    t.status='escalated' and t.route='human'
    and exists(select from public.triage where ticket_id=target and not fired_rules @> '[{"rule":"risk"}]'::jsonb)
    and not exists(select from public.replies where ticket_id=target)
 )) then
   update public.tickets set status='resolved',resolved_by=actor,resolved_at=now() where id=target;
   return true;
 end if;
 if operation is distinct from 'approve' or t.status<>'escalated' then return false; end if;
 select * into r from public.replies where id=draft and ticket_id=target for update;
 if not found or not r.review_candidate or r.approved_by_human or length(trim(r.body))=0
    or r.self_confidence not between 0.5 and 1
    or jsonb_typeof(r.cited_article_ids)<>'array' or jsonb_array_length(r.cited_article_ids)=0
    or exists(select from jsonb_array_elements_text(r.cited_article_ids) c(id)
       where not exists(select from public.kb_articles k where k.id::text=c.id and k.department=r.department))
 then return false; end if;
 update public.replies set approved_by_human=true, reviewed_by=actor, reviewed_at=now() where id=draft;
 update public.tickets set status='approved' where id=target;
 return true;
end $$;
revoke all on function review_ticket(uuid,uuid,text,uuid) from public,anon,authenticated;
grant execute on function review_ticket(uuid,uuid,text,uuid) to service_role;
alter table replies add column review_candidate boolean not null default false;
create unique index one_candidate on replies(ticket_id) where review_candidate;
create function public.record_triage(actor uuid,target uuid,decision jsonb,record_data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare t public.tickets; tr public.triage;
begin
 if not exists(select from auth.users where id=actor and raw_app_meta_data->>'desk_role'='reviewer') then return null; end if;
 update public.tickets set route=decision->>'route',priority=decision->>'priority',status='escalated'
   where id=target and owner_id=actor and route is null and status='open' returning * into t;
 if not found then return null; end if;
 insert into public.triage(ticket_id,jev_request,jev_response,model,latency_ms,input_tokens,cost_usd,fired_rules,policy)
 values(target,record_data->'jev_request',record_data->'jev_response',record_data->>'model',
   (record_data->>'latency_ms')::int,(record_data->>'input_tokens')::int,
   (record_data->>'cost_usd')::numeric,decision->'firedRules',record_data->'policy') returning * into tr;
 return jsonb_build_object('ticket',t,'triage_record',tr);
end $$;
revoke all on function record_triage(uuid,uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function record_triage(uuid,uuid,jsonb,jsonb) to service_role;
commit;
