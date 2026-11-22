-- Read-only login for Leedly's own jobs (2026-11-21):
--   * sales ledger Edge Function scanner-sync (project pazqgxondntlkksbpjiz) copies each domain's latest grade to leads
--   * LeedlyAi/lia nightly prospect import (.github/workflows/prospects-import.yml) refreshes D1 prospects
-- Applied by LeedlyAi/lia portal/scripts/setup-prospect-import.sh (Clayton or Ari runs it), not by an agent.
-- No contact columns (name, email, phone, ip hash) and no other tables. Created NOLOGIN here; the password is set by
-- LeedlyAi/lia portal/scripts/setup-prospect-import.sh as a SCRAM verifier, so the plain password never reaches Supabase.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'leedly_reader') then create role leedly_reader nologin; end if;
end $$;
alter role leedly_reader set default_transaction_read_only = on;
alter role leedly_reader set statement_timeout = '60s';
grant usage on schema public to leedly_reader;
grant select (id, created_at, normalized_domain, website_url, business_type, city_or_service_area, status, scan_tier)
  on public.scan_requests to leedly_reader;
grant select (id, scan_request_id, created_at, overall_grade, ai_visibility_score, agent_readiness_score,
              top_issues_json, recommended_offer, report_url, llm_summary)
  on public.scan_results to leedly_reader;
drop policy if exists leedly_reader_select on public.scan_requests;
create policy leedly_reader_select on public.scan_requests for select to leedly_reader using (true);
drop policy if exists leedly_reader_select on public.scan_results;
create policy leedly_reader_select on public.scan_results for select to leedly_reader using (true);
