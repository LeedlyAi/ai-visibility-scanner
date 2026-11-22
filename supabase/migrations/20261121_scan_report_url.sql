-- report.leedly.com link on every fully measured scan (2026-11-21).
-- Set only when ChatGPT mentions AND the home page were measured and there is a real grade,
-- matching the scan-report function's own check. Partial scans keep report_url null.
create or replace function public.set_scan_report_url() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.report_url is null
     and (new.technical_findings_json->'llm_mentions'->>'measured')::boolean is true
     and (new.technical_findings_json->'site_checks'->>'home_measured')::boolean is true
     and new.overall_grade is not null and new.overall_grade <> 'N/A' then
    new.report_url := 'https://report.leedly.com/r/' || new.id;
  end if;
  return new;
end $$;
drop trigger if exists scan_results_report_url on public.scan_results;
create trigger scan_results_report_url before insert or update on public.scan_results
  for each row execute function public.set_scan_report_url();
