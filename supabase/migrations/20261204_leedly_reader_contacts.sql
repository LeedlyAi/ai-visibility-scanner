-- leedly_reader may read the contact a visitor left with their scan (2026-12-04).
-- Why: the sales ledger's scanner-sync (project pazqgxondntlkksbpjiz) now creates a ledger lead for every completed scan
-- that left an email, so it reaches intel.leedly.com/prospects. Before, submit-scan only made a GHL contact without an
-- opportunity and leedly-sync never saw it (Sammy Taggett, evlvd.ai, 12/03). The visitor gave these fields for a report
-- and we already copy them to GHL; the ledger is our own CRM. Still read-only, still no ip_address_hash.
grant select (name, email, phone) on public.scan_requests to leedly_reader;
