-- Atomic scan limiter for submit-scan.
-- The old limiter read three counts, then inserted two rows. Parallel requests all read the
-- same counts before any insert landed, so one domain reached 9 scans against its 6/day cap
-- (rate_limits readback, 2026-12-18). This function takes a transaction-scoped advisory lock
-- per identifier, counts and inserts inside that lock, so two requests for the same IP or
-- domain run one after the other and the caps hold under any amount of parallel traffic.
--
-- Returns 'ok' (both rows inserted), 'ip_limit' or 'domain_limit' (nothing inserted).

create or replace function public.claim_scan_slot(
  p_ip text,
  p_domain text,
  p_ip_per_hour int,
  p_ip_per_day int,
  p_domain_per_day int
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  k_ip bigint := hashtextextended('rate_limits:ip:' || p_ip, 0);
  k_dom bigint := hashtextextended('rate_limits:domain:' || p_domain, 0);
  ip_hour int;
  ip_day int;
  dom_day int;
begin
  if p_ip is null or p_ip = '' or p_domain is null or p_domain = '' then
    raise exception 'claim_scan_slot: identifier required';
  end if;

  -- Lock both keys in a fixed order so two requests can never deadlock.
  perform pg_advisory_xact_lock(least(k_ip, k_dom));
  perform pg_advisory_xact_lock(greatest(k_ip, k_dom));

  select count(*) filter (where created_at >= now() - interval '1 hour'),
         count(*)
    into ip_hour, ip_day
    from rate_limits
   where identifier = p_ip and kind = 'ip'
     and created_at >= now() - interval '1 day';

  if ip_hour >= p_ip_per_hour or ip_day >= p_ip_per_day then
    return 'ip_limit';
  end if;

  select count(*) into dom_day
    from rate_limits
   where identifier = p_domain and kind = 'domain'
     and created_at >= now() - interval '1 day';

  if dom_day >= p_domain_per_day then
    return 'domain_limit';
  end if;

  insert into rate_limits (identifier, kind) values (p_ip, 'ip'), (p_domain, 'domain');
  return 'ok';
end;
$$;

revoke all on function public.claim_scan_slot(text, text, int, int, int) from public, anon, authenticated;
grant execute on function public.claim_scan_slot(text, text, int, int, int) to service_role;
