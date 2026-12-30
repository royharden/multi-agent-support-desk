import assert from "node:assert/strict";
import {readFileSync, readdirSync} from "node:fs";
import {registerHooks} from "node:module";
import {PGlite} from "@electric-sql/pglite";
import {vector} from "@electric-sql/pglite/vector";
import {route, DEFAULT_POLICY as policy} from "../src/lib/routing.ts";
const cases=JSON.parse(readFileSync("scripts/cases.json","utf8"));
import {requestHigh} from "./priority.mjs";

const db = new PGlite({extensions:{vector}});
const query = async (sql, params=[]) => (await db.query(sql,params)).rows;
const owner=crypto.randomUUID(), stranger=crypto.randomUUID(), staff=crypto.randomUUID();
await db.exec(`
 create role anon; create role authenticated; create role service_role bypassrls;
 create schema auth;
 create table auth.users(id uuid, raw_app_meta_data jsonb);
 create function auth.uid() returns uuid language sql as $$select current_setting('desk.uid')::uuid$$;
 grant usage on schema auth to authenticated;
 insert into auth.users values ('${owner}','{"desk_role":"reviewer"}'), ('${stranger}','{"desk_role":"reviewer"}'), ('${staff}','{}');
`);
for (const file of readdirSync("supabase/migrations").sort()) {
  await db.exec(readFileSync("supabase/migrations/"+file,"utf8"));
}
const article = (await query("insert into kb_articles(department,title,body) values ('billing','Refund policy','Reply from your primary email for a refund review.') returning id"))[0].id;

await query("update kb_articles set embedding=$1::vector",[JSON.stringify(Array(1536).fill(.1))]);
for (const role of ["anon","authenticated"]) {
  const allowed=await query("select proname from pg_proc where proname in ('record_triage','review_ticket','increment_usage_counter','match_kb_articles') and has_function_privilege($1,oid,'EXECUTE')",[role]);
  assert.deepEqual(allowed,[]);
}
// Thin test double for the SDK. SQL, policies, migrations and handlers are real.
function table(name) {
  let op="select * from "+name, filters=[], args=[], single=false;
  const param=v=>{args.push(typeof v==="object"?JSON.stringify(v):v);return "$"+args.length};
  return {
    select(){return this}, limit(){return this},
    eq(k,v){filters.push(k+"="+param(v));return this},
    is(k,v){assert.equal(v,null);filters.push(k+" is null");return this},
    single(){single=true;return this}, maybeSingle(){return this.single()},
    insert(row){if(Array.isArray(row)) [row]=row;
      op="insert into "+name+"("+Object.keys(row)+") values ("+Object.values(row).map(param)+")";return this},
    update(row){op="update "+name+" set "+Object.entries(row).map(([k,v])=>k+"="+param(v));return this},
    async then(resolve,reject){
      try {
        const rows=await query(op+(filters.length?" where "+filters.join(" and "):"")+(op.startsWith("select")?"":" returning *"),args);
        resolve({data:single?rows[0]:rows});
      } catch(e){reject(e)}
    }
  };
}
let falseSuccess=false;
globalThis.testAdmin={
  auth:{async getUser(token){
    const id=new Map([["owner",owner],["other",stranger],["staff",staff]]).get(token);
    return {data:{user:id?{id,app_metadata:{desk_role:id===staff?"staff":"reviewer"}}:null}};
  }},
  from:table,
  async rpc(fn,args){
    await db.exec("set role service_role");
    try {
    if(fn==="match_kb_articles")return {data:await query("select * from match_kb_articles($1,$2,$3)",Object.values(args))};
    if(falseSuccess && fn==="review_ticket")return {data:{ok:true}};
    const vals=Object.values(args).map(v=>v && typeof v==="object"?JSON.stringify(v):v);
    return {data:(await query("select "+fn+"("+vals.map((_,i)=>"$"+(i+1))+") as result",vals))[0].result};
    } catch {return {error:true}} finally {await db.exec("reset role")}
  }
};
registerHooks({resolve(spec,ctx,next){
  if(spec.startsWith("npm:@supabase/")) return {shortCircuit:true,url:"data:text/javascript,export const createClient=()=>globalThis.testAdmin"};
  return next(spec,ctx);
}});
const handlers={};
for(const fn of ["triage","agent-reply","seed-kb"]){
  globalThis.Deno={env:{get:k=>({SUPABASE_URL:"fixture",SUPABASE_SERVICE_ROLE_KEY:"fixture",TYPESAFE_API_KEY:"fixture",OPENAI_API_KEY:"fixture"})[k]},serve:f=>handlers[fn]=f};
  await import("../supabase/functions/"+fn+"/index.ts");
}
let choice, completion, malformed=false;
globalThis.fetch=async url=>{
  if(url.includes("systemone"))return Response.json({answers:{department:{choice,confidence:.9},frustration:{score:0},needs_human:malformed?{}:{noul:.1},urgent:{noul:.1}}});
  if(url.endsWith("/embeddings"))return Response.json({data:[{embedding:Array(1536).fill(.1)}]});
  assert(url.endsWith("/chat/completions"));
  return completion===null?new Response("",{status:400}):Response.json({choices:[{message:{content:completion}}]});
};
async function post(fn,body,token="owner",expected=200){
  const res=await handlers[fn](new Request("https://fixture.invalid",{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(body)}));
  const result=await res.json();
  assert.equal(res.status,expected,JSON.stringify([fn,body.action,res.status,result.error]));
  return result;
}
let target, before=[0,0,0], after=[0,0,0];
choice="billing";
const probe=(await post("triage",{action:"create_tickets",tickets:[{subject:"Refund",body:"Please help"}]})).tickets[0];
const retry={action:"triage",ticket_id:probe.id,policy};
malformed=true;
await post("triage",retry,"owner",422);
malformed=false;
await db.exec("alter table triage add constraint simulated_outage check(false)");
await post("triage",retry,"owner",409);
assert.equal((await query("select route from tickets where id=$1",[probe.id]))[0].route,null);
await db.exec("alter table triage drop constraint simulated_outage");
await post("triage",retry);
await post("triage",retry,"owner",404);
const start=performance.now();
for(const [subject,department,routeLabel,priority] of cases){
  choice=department;
  const {tickets:[ticket]}=await post("triage",{action:"create_tickets",tickets:[{subject,body:subject}]});
  target??=ticket.id;
  const {decision}=await post("triage",{action:"triage",ticket_id:ticket.id,policy});
  const base=route({department,departmentConfidence:.9,needs_human:.1,frustrationScore:0});
  for(const [d,counts] of [[base,before],[decision,after]]){
    counts[0]+=Number(d.route===routeLabel);
    counts[1]+=Number(d.priority===priority);
    counts[2]+=Number(priority==="P1" && d.route==="human");
  }
}
console.log({before,after,meanIntakeMs:(performance.now()-start)/cases.length});
assert.deepEqual(after,[10,10,5]);
const uncertain=(await query("select id from tickets where subject='What is this?'"))[0];
await post("agent-reply",{action:"resolve",ticket_id:uncertain.id},"other",409);
await post("agent-reply",{action:"resolve",ticket_id:uncertain.id});
assert.deepEqual(await query("select * from replies"),[]);
await post("agent-reply",{action:"resolve",ticket_id:target},"owner",409);
const draft={action:"draft",ticket_id:target,agent_min_confidence:0};
const text="Please reply from your primary email so our team can review your refund.";
const valid=text+"\nCONFIDENCE: 0.9\nCITED: "+article;
const preview=async()=>query("select body from replies where approved_by_human and reviewed_by is not null");
for(completion of [text+"\nCITED: "+article,text+"\nCONFIDENCE: 1",valid+",unknown",valid.replace("0.9","0.1"),null]){
  await post("agent-reply",draft,"owner",completion===null?502:422);
  assert.deepEqual(await query("select * from replies"),[]);
  assert.deepEqual(await preview(),[]);
}
console.log("Missing evidence → human hold. Customer preview empty.");
completion=valid;
const {reply_record:reply}=await post("agent-reply",draft);
const approve={action:"approve",ticket_id:target,reply_id:reply.id};
const resolve={action:"resolve",ticket_id:target};
for(const token of ["public-key","staff"]){
  for(const action of [approve,resolve,draft])await post("agent-reply",action,token,403);
  await post("triage",{action:"create_tickets"},token,403);
  await post("seed-kb",{action:"seed"},token,403);
}
await post("seed-kb",{action:"seed"},"owner",403);
await post("agent-reply",draft,"other",404);
await post("agent-reply",approve,"other",409);
await db.exec("set role authenticated");
await assert.rejects(query("select review_ticket($1,$2,'approve',$3)", [owner,target,reply.id]),/permission denied/);
await db.exec("reset role; set role anon");
await assert.rejects(query("select increment_usage_counter('probe')"),/permission denied/);
await assert.rejects(query("select match_kb_articles('billing', '[]', 3)"),/permission denied/);
await db.exec("reset role");
await post("agent-reply",resolve,"owner",409);
await post("agent-reply",{...approve,reply_id:crypto.randomUUID()},"owner",409);
falseSuccess=true;
await post("agent-reply",approve,"owner",409);
falseSuccess=false;
for(const name of ["tickets","triage","replies","kb_articles"]){
  await db.exec("set role anon");
  await assert.rejects(query("select * from "+name),/permission denied/);
  await db.exec("reset role");
  for(const uid of [stranger,staff,owner]){
    await db.exec("set desk.uid='"+uid+"'; set role authenticated");
    assert.equal((await query("select * from "+name)).length>0,uid===owner || (uid===stranger && name==="kb_articles"));
    await assert.rejects(query("delete from "+name),/permission denied/);
    await db.exec("reset role");
  }
}
assert.deepEqual(await preview(),[]);
await post("agent-reply",approve);
await post("agent-reply",approve,"owner",409);
await post("agent-reply",resolve,"other",409);
await post("agent-reply",resolve);
await post("agent-reply",resolve,"owner",409);
assert.deepEqual(await preview(),[{body:text}]);
assert.deepEqual(await query("select reviewed_by,resolved_by from replies join tickets on tickets.id=ticket_id"),[{reviewed_by:owner,resolved_by:owner}]);
console.log("Customer preview after approval:",text);
const decisions=await query("select 'T1' as ticket_id, route, priority, approved_by_human, reviewed_by=$2 as verified from tickets join replies on ticket_id=tickets.id where tickets.id=$1",[target,owner]);
assert.deepEqual(decisions,[{ticket_id:"T1",route:"human",priority:"P1",approved_by_human:true,verified:true}]);
const fixture=JSON.parse(readFileSync("scripts/reviewer.jsonl","utf8"));
assert.equal(fixture.ticket_id,decisions[0].ticket_id);
console.log("Synthetic reviewer label",JSON.stringify(fixture));
for(const state of ["pending","approved"]){
  const ok=await requestHigh(async (tool,args)=>({
    read_ticket:{outcome:"ok",ticket_id:"T1",priority:"normal",version:1},
    request_priority:{outcome:"pending",request_id:"R1"},
    get_receipt:{outcome:"ok",receipt:{request_id:args.request_id,ticket_id:"T1",priority:"high",state,reviewer:"fixture",decided_at:"2026-12-30"}}
  })[tool],"T1");
  assert.equal(ok,state==="approved");
}
await db.close();
console.log("Review checks passed");
