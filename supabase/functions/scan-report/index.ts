// scan-report: public scorecard for one finished scan, by scan_results.id (a UUID, not guessable).
//   GET /scan-report/<id>.json  -> measured facts only (no name, email or phone)
//   GET /scan-report/<id>.png   -> 1200x630 scorecard image for emails
// Only scans where ChatGPT mentions AND the home page were actually measured get a card.
// Anything else is 404, so a partial scan can never show a made-up "0/100".
// Served to the public through report.leedly.com (Cloudflare Pages project scan-reports).
import React from "https://esm.sh/react@18.2.0";
import { ImageResponse } from "https://deno.land/x/og_edge@0.0.6/mod.ts";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Facts = {
  id: string; domain: string; grade: string; visibility: number; readiness: number;
  chatgpt_mentions: number; referring_domains: number | null; brand_on_google: boolean | null;
  checks: { key: string; label: string; ok: boolean }[]; crawlers_blocked: string[]; scanned_on: string;
};

async function load(id: string): Promise<Facts | null> {
  const sel = "id,created_at,overall_grade,ai_visibility_score,agent_readiness_score,technical_findings_json,serp_findings_json,scan_requests!inner(normalized_domain,status)";
  const r = await fetch(`${URL_}/rest/v1/scan_results?id=eq.${id}&select=${sel}`, { headers: { apikey: KEY, authorization: `Bearer ${KEY}` } });
  if (!r.ok) return null;
  const row = (await r.json())[0];
  if (!row || row.scan_requests?.status !== "complete") return null;
  const t = row.technical_findings_json || {}, sc = t.site_checks || {}, lm = t.llm_mentions || {};
  if (lm.measured !== true || sc.home_measured !== true || !row.overall_grade || row.overall_grade === "N/A") return null;
  const blocked: string[] = Array.isArray(sc.ai_crawlers_blocked) ? sc.ai_crawlers_blocked : [];
  const serp = row.serp_findings_json || {};
  const checks = [
    { key: "schema", label: "Business schema markup", ok: !!sc.json_ld },
    { key: "title", label: "Page title", ok: !!sc.title },
    { key: "meta", label: "Meta description", ok: !!sc.meta_description },
    { key: "h1", label: "Main heading (H1)", ok: !!sc.h1 },
    { key: "sitemap", label: "XML sitemap", ok: !!sc.sitemap_xml },
    { key: "crawlers", label: "AI crawlers allowed", ok: blocked.length === 0 },
    { key: "llms", label: "llms.txt file", ok: !!sc.llms_txt },
    { key: "https", label: "Secure (HTTPS)", ok: !!sc.https_ok },
  ];
  return {
    id, domain: row.scan_requests.normalized_domain, grade: row.overall_grade,
    visibility: row.ai_visibility_score ?? 0, readiness: row.agent_readiness_score ?? 0,
    chatgpt_mentions: Number(lm.chatgpt_mentions) || 0,
    referring_domains: t.measured === true && t.referring_domains != null ? Number(t.referring_domains) : null,
    brand_on_google: serp.measured === true ? !!serp.domain_in_serp : null,
    checks, crawlers_blocked: blocked, scanned_on: String(row.created_at).slice(0, 10),
  };
}

const C = { navy: "#0d1229", ink: "#1c2434", muted: "#4b556b", line: "#e4e8f2", paper: "#f4f6fb", orange: "#f05a28", green: "#15803d", red: "#c2410c", amber: "#b45309" };
const gradeColor = (g: string) => (g === "A" || g === "B" ? C.green : g === "C" ? C.amber : C.red);
const h = (style: Record<string, unknown>, ...children: unknown[]) => React.createElement("div", { style: { display: "flex", ...style } }, ...children);
const fmtDate = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

function card(f: Facts) {
  const tile = (label: string, value: string, sub: string, color: string) =>
    h({ flexDirection: "column", background: "#fff", border: `2px solid ${C.line}`, borderRadius: 18, padding: "18px 22px", width: 232 },
      h({ fontSize: 20, color: C.muted }, label),
      h({ fontSize: 54, fontWeight: 700, color, marginTop: 4 }, value),
      h({ fontSize: 18, color: C.muted }, sub));
  const pill = (c: { label: string; ok: boolean }) =>
    h({ alignItems: "center", width: 520, marginBottom: 10 },
      h({ width: 64, justifyContent: "center", borderRadius: 8, padding: "3px 0", fontSize: 18, fontWeight: 700, color: "#fff", background: c.ok ? C.green : C.red, marginRight: 14 }, c.ok ? "YES" : "NO"),
      h({ fontSize: 24, color: C.ink }, c.label));
  const missing = f.checks.filter((c) => !c.ok).length;
  return h({ width: 1200, height: 630, background: C.paper, flexDirection: "column", padding: "40px 52px", fontFamily: "sans-serif" },
    h({ justifyContent: "space-between", alignItems: "center" },
      h({ flexDirection: "column" },
        h({ fontSize: 22, color: C.orange, fontWeight: 700, letterSpacing: 2 }, "AI VISIBILITY SCAN"),
        h({ fontSize: 46, color: C.navy, fontWeight: 700, marginTop: 4 }, f.domain)),
      h({ width: 120, height: 120, borderRadius: 60, background: gradeColor(f.grade), color: "#fff", fontSize: 72, fontWeight: 700, alignItems: "center", justifyContent: "center" }, f.grade)),
    h({ marginTop: 28 },
      h({ flexDirection: "column", marginRight: 40 },
        h({ marginBottom: 16 },
          tile("AI Visibility", String(f.visibility), "out of 100", gradeColor(f.visibility >= 60 ? "A" : f.visibility >= 30 ? "C" : "F")),
          h({ width: 16 }),
          tile("ChatGPT mentions", String(f.chatgpt_mentions), f.chatgpt_mentions === 0 ? "not recommended yet" : "times cited", f.chatgpt_mentions === 0 ? C.red : C.green)),
        h({},
          tile("Agent Readiness", String(f.readiness), "out of 100", gradeColor(f.readiness >= 80 ? "A" : f.readiness >= 50 ? "C" : "F")),
          h({ width: 16 }),
          tile("Sites linking to you", f.referring_domains == null ? "n/a" : f.referring_domains.toLocaleString("en-US"), "referring domains", C.ink))),
      h({ flexDirection: "column", paddingTop: 4 },
        h({ fontSize: 22, color: C.muted, marginBottom: 14 }, missing ? `${missing} of ${f.checks.length} AI basics missing` : "All AI basics in place"),
        ...f.checks.map(pill))),
    h({ marginTop: "auto", justifyContent: "space-between", fontSize: 18, color: C.muted },
      h({}, `Scanned ${fmtDate(f.scanned_on)}`),
      h({ color: C.navy, fontWeight: 700 }, "leedly.com")));
}

Deno.serve(async (req) => {
  const m = new URL(req.url).pathname.match(/\/scan-report\/([0-9a-f-]{36})\.(png|json)$/);
  if (!m || !UUID.test(m[1])) return new Response("not found", { status: 404 });
  const f = await load(m[1]);
  if (!f) return new Response("not found", { status: 404 });
  if (m[2] === "json")
    return new Response(JSON.stringify(f), { headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" } });
  return new ImageResponse(card(f) as any, { width: 1200, height: 630, headers: { "cache-control": "public, max-age=86400" } });
});
