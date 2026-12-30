# Support desk with reviewer approval

Support reviewers need to spot refund requests before a plausible answer turns into a commitment. This desk routes sensitive tickets to a person, shows the help article behind each draft and keeps the customer preview empty until a reviewer approves that exact saved reply. It has no delivery or payment connector.

## Try a refund

With Node 24.22.1 and npm, run this from the application directory in PowerShell 7 or a POSIX shell.

```sh
npm ci --ignore-scripts --no-audit --no-fund && npm run demo
```

Installation needs package registry access. The demo needs no keys or listening ports. It runs the routing tests and the actual request handlers with synthetic Auth, SDK transport and model responses, plus fresh in-memory PostgreSQL with pgvector. It applies every migration. A generic operation failure in the output comes from a deliberate provider error.

1. A simulated classifier calls “Please refund my invoice” routine billing. The refund rule overrides that suggestion to human review at P1.
2. Missing citations, absent confidence, unknown citations, low confidence and an upstream error each leave the ticket on hold without a preview. The demo retries with evidence from the refund policy.
3. Public credentials, a staff account, another reviewer, a mismatched draft and a misleading success cannot approve. The owner approves once. The preview reads “Please reply from your primary email so our team can review your refund.”
4. Resolution records the reviewer separately. Duplicate decisions fail. A non-risk human referral without a draft can close silently.

## Design and controls

The React desk signs reviewers in with Supabase Auth. Each Edge Function verifies the bearer with Auth and checks server-managed app metadata. The browser can read only the reviewer's own tickets, triage and replies. The curated knowledge base is shared across reviewers in a single desk. Only a reviewer with curator permission may seed or add articles. Direct browser writes are disabled.

The [triage function](supabase/functions/triage/index.ts) validates classifier signals and applies risk, urgency and uncertainty rules. A transaction saves the route and its evidence together. [Drafting](supabase/functions/agent-reply/index.ts) retrieves department articles and checks cited IDs against the retrieved set. The score floor is 0.5. A reviewer must still check that the text follows the article. The [database transition](supabase/migrations/20261230000000_review.sql) locks the ticket, checks current role and ownership, validates the draft and records identity and time. No arbitrary replacement text is accepted. This continues the existing desk's routing, specialist retrieval and UI. No external project source was imported.

## Measured synthetic results

The previous workflow could mark a confident draft answered before review. The target for this small regression set was at least 80% exact routing and priority, full risk recall and zero unauthorized previews. [Ten labelled cases](scripts/cases.json) were fixed before implementing the new rules. Columns are subject, simulated department, expected route and expected priority. The first two fields drive the test. The baseline uses the prior rule behavior with the same calm signals and no risk override.

| Measure | Baseline | Reviewed workflow |
|---|---:|---:|
| Exact route | 5/10 | 10/10 |
| Exact priority | 5/10 | 10/10 |
| Risk routed to human | 0/5 | 5/5 |
| Invalid evidence or failed provider producing a preview | unmeasured | 0/5 |
| Unauthorized sends | unmeasured | 0 observed, local preview only |

The [test harness](scripts/check.mjs) measured 6.65 ms mean local intake and routing per case in one run on Windows with default policy. This excludes startup, draft generation and human time. Confidence was 0.9, frustration 0 and urgency and human-need scores 0.1. These cases test rule behavior with supplied classifications. They do not measure live model accuracy. The set is small, English only and includes risk phrases known to the rule author. Unseen wording can escape the risk rule. Every draft still needs review.

One synthetic approval preserved the draft. Actual reviewer unchanged acceptance is unavailable with zero human observations. Cost per live ticket and provider latency are unknown. No model was called in the demo. The interface's token estimate covers triage alone. A live evaluation must separately record embedding, generation and retry costs and latency.

## Operating guide

- Run `npm run lint`, `npm run typecheck` and `npm run build`. The demo discards its database at exit. Rerun for a fresh scenario.
- For an isolated Supabase environment, take a snapshot first. Keep clients disconnected until all migrations are applied in order and all three functions are updated. Provision synthetic Auth accounts with admin-managed `app_metadata.desk_role` set to `reviewer` and optional `curator: true`. Legacy rows have no assigned owner and require separate provenance review.
- Configure `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` for the browser. Keep `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `TYPESAFE_API_KEY` and `OPENAI_API_KEY` server-side. The interactive desk uses live triage and may incur charges. Only use it with an approved budget. Optional synthetic drafting needs both `ALLOW_SYNTHETIC=true` on the server and the mock toggle in the desk. `VITE_SYNTHETIC_DRAFTS=true` selects it initially. Triage remains live.
- Start Vite with `npm run dev -- --host 127.0.0.1 --port <reserved-port> --strictPort`. Sign in, seed articles as a curator, add a synthetic ticket, select it in the queue, open the cited article and approve only after comparing it with the draft. Refresh after an ambiguous result. Retry held work after restoring the provider or adding evidence. Leave incorrect drafts pending for manual investigation.
- Extend [risk and evidence checks](supabase/functions/_shared/review.ts) alongside new labelled cases. The [priority adapter](scripts/priority.mjs) accepts a scoped tool caller. Its receipt can confirm priority only. The [synthetic reviewer label](scripts/reviewer.jsonl) is a sample for offline comparison. Neither integration has been tested against a peer service.
- For rollback, stop intake, preserve decision records and restore the snapshot in isolation. Keep anonymous reads and previous automatic reply paths disabled. Do not reconnect clients until the denial and replay checks pass.
