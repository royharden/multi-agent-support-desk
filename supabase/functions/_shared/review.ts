import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";

export async function reviewer(req: Request, admin: SupabaseClient) {
  const token = /^Bearer ([^\s]+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  const user = data?.user;
  return !error && user?.app_metadata?.desk_role === "reviewer" ? user : null;
}

export function risk(text: string) {
  return /\b(refunds?|money back|chargebacks?|hacked|fraud|unauthori[sz]ed)\b/i.test(text);
}

export function evidence(content: string, ids: string[], threshold: number) {
  const lines = content.trim().split(/\r?\n/);
  const citations = lines.filter(l => /^\s*CITED:/i.test(l));
  const scores = lines.filter(l => /^\s*CONFIDENCE:/i.test(l));
  if (citations.length !== 1 || scores.length !== 1) return null;
  const cited = citations[0].split(":").slice(1).join(":").split(",").map(id => id.trim());
  const value = scores[0].split(":").slice(1).join(":").trim();
  const reply = lines.filter(l => !/^\s*(CITED|CONFIDENCE):/i.test(l)).join("\n").trim();
  if (!/^(0(\.\d+)?|1(\.0+)?)$/.test(value) || Number(value) < Math.max(.5, threshold)
      || !reply || reply.length > 8000 || cited.some(id => !id || !ids.includes(id))) return null;
  return {reply, cited_article_ids: cited, self_confidence: Number(value)};
}
