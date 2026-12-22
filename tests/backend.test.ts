// Exercise the real Edge Function handler with deterministic, in-memory HTTP
// fixtures. No test can reach a provider, database, webhook, or CRM.
type Handler = (req: Request) => Promise<Response>;
let handler: Handler;
const originalServe = Deno.serve;
Deno.serve = ((fn: Handler) => {
  handler = fn;
  return {};
}) as typeof Deno.serve;
try {
  await import("../supabase/functions/submit-scan/index.ts");
} finally {
  Deno.serve = originalServe;
}

const SCAN_ID = "1388c2e4-6697-4bfa-8906-c4b805460d61";
const REPORT_URL = "https://report.leedly.com/r/7a1d2b30-5c4e-4f6a-9b8c-0d1e2f3a4b5c";
const jsonResponse = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json" },
});
function assert(value: unknown, message = "Assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
function equal(actual: unknown, expected: unknown, message = "Values differ") {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
  }
}

type Options = {
  row?: Record<string, any> | null;
  lookupStatus?: number;
  updateStatus?: number;
  emptyUpdate?: boolean;
  raceEmail?: string;
  crm?: boolean;
  crmStatus?: number;
  resultsStatus?: number;
  missingResults?: boolean;
  resultsThrow?: boolean;
  reportUrl?: string | null;
};

async function fixture(options: Options, run: (test: any) => Promise<void>) {
  let row = options.row === undefined ? {
    id: SCAN_ID, normalized_domain: "example.com", website_url: "https://example.com/",
    status: "complete", email: null, name: "Existing Owner", phone: "+15555550123",
    consent_given: true, business_type: "Existing industry", city_or_service_area: "Existing city",
  } : structuredClone(options.row);
  const calls: Array<{ url: URL; method: string; body: any }> = [];
  const savedResult = {
    scan_request_id: SCAN_ID, ai_visibility_score: 42, agent_readiness_score: 78,
    overall_grade: "C", top_issues_json: [{ title: "Missing homepage description" }],
    technical_findings_json: { llm_mentions: { chatgpt_mentions: 2, measured: true } },
    report_url: options.reportUrl === undefined ? REPORT_URL : options.reportUrl,
  };
  const originalFetch = globalThis.fetch;
  const originalGet = Deno.env.get;
  const originalError = console.error;
  Deno.env.get = ((name: string) => ({
    SUPABASE_URL: "https://fixture.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "fixture-server-key",
    DATAFORSEO_LOGIN: "fixture", DATAFORSEO_PASSWORD: "fixture",
    ...(options.crm ? { GHL_API_KEY: "fixture-crm-key", GHL_LOCATION_ID: "fixture-location" } : {}),
  }[name])) as typeof Deno.env.get;
  console.error = () => {};
  globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, body });
    if (url.hostname === "services.leadconnectorhq.com") {
      assert(options.crm, "Unexpected CRM call");
      equal(url.pathname, "/contacts/upsert");
      return jsonResponse({ contact: { id: "fixture-contact" } }, options.crmStatus || 200);
    }
    assert(url.hostname === "fixture.supabase.co", `Unexpected external request: ${url.hostname}`);
    if (url.pathname === "/rest/v1/scan_results") {
      equal(method, "GET", "Unlock must not write results");
      equal(url.searchParams.get("scan_request_id"), `eq.${SCAN_ID}`);
      if (options.resultsThrow) throw new Error("fixture results lookup failure");
      return jsonResponse(options.missingResults ? [] : [savedResult], options.resultsStatus || 200);
    }
    equal(url.pathname, "/rest/v1/scan_requests", "Unlock must not use other tables");
    equal(url.searchParams.get("id"), `eq.${SCAN_ID}`);
    equal(url.searchParams.get("normalized_domain"), "eq.example.com");
    equal(url.searchParams.get("status"), "eq.complete");
    const matches = row?.id === SCAN_ID && row?.normalized_domain === "example.com" && row?.status === "complete";
    if (method === "GET") return jsonResponse(matches ? [row] : [], options.lookupStatus || 200);
    equal(method, "PATCH", "Unlock must never insert a scan");
    equal(new Headers(init.headers).get("Prefer"), "return=representation");
    equal(Object.keys(body), ["email"], "Profile fields and consent must not be overwritten");
    if (options.updateStatus) return jsonResponse({ message: "private fixture DB error" }, options.updateStatus);
    if (options.raceEmail && row) row.email = options.raceEmail;
    const emailFilter = url.searchParams.get("email");
    const emailMatches = emailFilter === "is.null" ? row?.email === null : emailFilter === "eq." && row?.email === "";
    if (!matches || !emailMatches || options.emptyUpdate) return jsonResponse([]);
    row!.email = body.email;
    return jsonResponse([{ id: row!.id }]);
  }) as typeof fetch;
  try {
    await run({
      calls, savedResult,
      row: () => row,
      request: async (body: Record<string, unknown>) => {
        const response = await handler(new Request("https://fixture.supabase.co/functions/v1/submit-scan", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        }));
        return { status: response.status, data: await response.json() };
      },
    });
  } finally {
    globalThis.fetch = originalFetch;
    Deno.env.get = originalGet;
    console.error = originalError;
  }
}

const unlock = (extras = {}) => ({ website_url: "https://example.com/", scan_request_id: SCAN_ID, email: "reader@example.com", ...extras });

Deno.test("email-only unlock saves exactly one completed scan and preserves profile and consent", async () => {
  await fixture({}, async (t) => {
    const before = structuredClone(t.row());
    const result = await t.request(unlock({ email: "  Reader@Example.COM  ", name: "Injected name", consent_given: false }));
    equal(result.status, 200);
    equal(result.data.contact_saved, true);
    equal(result.data.scan_request_id, SCAN_ID);
    equal(result.data.crm_status, "not_configured");
    equal(t.row(), { ...before, email: "reader@example.com" });
    equal(result.data.report_url, REPORT_URL);
    equal(t.calls.length, 3, "Only the lookup, conditional contact update and report-link read should run");
    equal(t.calls[2].url.searchParams.get("select"), "report_url");
  });
});

Deno.test("invalid emails, non-string URLs and invalid scan IDs fail before any side effect", async () => {
  for (const extra of [
    { email: "" }, { email: "bad-address" }, { email: "a@example.com\nBcc:other@example.com" },
    { email: "a@-bad.example" }, { email: "a".repeat(255) + "@example.com" }, { email: null },
    { scan_request_id: "" }, { scan_request_id: "not-a-uuid" }, { scan_request_id: null },
    { website_url: {} },
  ]) {
    await fixture({}, async (t) => {
      const result = await t.request(unlock(extra));
      equal(result.status, 400);
      assert(!result.data.contact_saved);
      equal(t.calls.length, 0);
    });
  }
});

Deno.test("missing, foreign-domain and unfinished scans cannot be claimed", async () => {
  for (const row of [null,
    { id: SCAN_ID, normalized_domain: "other.example", status: "complete", email: null },
    { id: SCAN_ID, normalized_domain: "example.com", status: "processing", email: null },
  ]) {
    await fixture({ row }, async (t) => {
      const result = await t.request(unlock());
      equal(result.status, 404);
      assert(!result.data.contact_saved);
      equal(t.calls.length, 1);
    });
  }
});

Deno.test("lookup and PATCH failures never report a successful save or expose DB errors", async () => {
  for (const options of [{ lookupStatus: 500 }, { updateStatus: 403 }]) {
    await fixture(options, async (t) => {
      const result = await t.request(unlock());
      equal(result.status, 503);
      assert(!result.data.contact_saved);
      assert(!JSON.stringify(result.data).includes("private fixture"));
      equal(t.row().email, null);
    });
  }
});

Deno.test("a zero-row PATCH never reports a successful save", async () => {
  await fixture({ emptyUpdate: true }, async (t) => {
    const result = await t.request(unlock());
    equal(result.status, 409);
    assert(!result.data.contact_saved);
    equal(t.row().email, null);
    equal(t.calls.filter((c: any) => c.method === "PATCH").length, 1);
  });
});

Deno.test("same-email retries succeed without another update, notification or CRM call", async () => {
  await fixture({ crm: true, row: { id: SCAN_ID, normalized_domain: "example.com", status: "complete", email: "reader@example.com" } }, async (t) => {
    const result = await t.request(unlock());
    equal(result.status, 200);
    equal(result.data.contact_saved, true);
    equal(result.data.crm_status, "unchanged");
    equal(result.data.report_url, REPORT_URL);
    equal(t.calls.length, 2);
  });
});

Deno.test("an existing different email cannot be overwritten", async () => {
  await fixture({ row: { id: SCAN_ID, normalized_domain: "example.com", status: "complete", email: "owner@example.com" } }, async (t) => {
    const result = await t.request(unlock());
    equal(result.status, 409);
    equal(t.row().email, "owner@example.com");
    equal(t.calls.length, 1);
    assert(!JSON.stringify(result.data).includes("owner@example.com"));
  });
});

Deno.test("concurrent same-email claims converge while different-email claims are protected", async () => {
  for (const address of ["reader@example.com", "other@example.com"]) {
    await fixture({ raceEmail: address }, async (t) => {
      const result = await t.request(unlock());
      equal(result.status, address === "reader@example.com" ? 200 : 409);
      equal(result.data.contact_saved === true, address === "reader@example.com");
      equal(t.row().email, address);
      equal(t.calls.filter((c: any) => c.method === "PATCH").length, 1);
    });
  }
});

Deno.test("skill and talk sources become GHL tags; unknown sources are dropped", async () => {
  for (const [src, tag] of [["skill-pr", "src-skill-pr"], ["skill-launch", "src-skill-launch"], ["talk", "src-talk"], ["Talk ", "src-talk"], ["src-mcp", null]]) {
    await fixture({ crm: true }, async (t) => {
      const result = await t.request(unlock({ lead_source: src }));
      equal(result.status, 200);
      const crm = t.calls.filter((c: any) => c.url.hostname === "services.leadconnectorhq.com");
      equal(crm.length, 1);
      equal(crm[0].body.tags, tag ? ["ai-scanner-lead", tag, "scan-report"] : ["ai-scanner-lead", "scan-report"]);
    });
  }
});

Deno.test("CRM handoff uses saved scores, existing profile and the allowed source tag", async () => {
  await fixture({ crm: true }, async (t) => {
    const result = await t.request(unlock({ lead_source: "how-to-ai" }));
    equal(result.status, 200);
    equal(result.data.contact_saved, true);
    equal(result.data.crm_synced, true);
    const crm = t.calls.filter((c: any) => c.url.hostname === "services.leadconnectorhq.com");
    equal(crm.length, 1);
    equal(crm[0].body.email, "reader@example.com");
    equal(crm[0].body.firstName, "Existing");
    equal(crm[0].body.lastName, "Owner");
    equal(crm[0].body.phone, "+15555550123");
    equal(crm[0].body.tags, ["ai-scanner-lead", "src-how-to-ai", "scan-report"]);
    const fields = Object.fromEntries(crm[0].body.customFields.map((f: any) => [f.key, f.field_value]));
    equal(fields.scan_report_url, REPORT_URL);
    equal(fields.ai_visibility_score, "42"); equal(fields.agent_readiness_score, "78");
    equal(fields.chatgpt_mentions, "2"); equal(fields.overall_grade, "C");
    assert(!("consent_given" in crm[0].body));
    assert(t.calls.every((c: any) => c.method !== "POST" || c.url.hostname === "services.leadconnectorhq.com"));
  });
});

Deno.test("CRM and saved-result outages do not reverse a successful contact save", async () => {
  for (const options of [{ crmStatus: 500 }, { resultsStatus: 500 }, { missingResults: true }, { resultsThrow: true }]) {
    await fixture({ crm: true, ...options }, async (t) => {
      const result = await t.request(unlock());
      equal(result.status, 200);
      equal(result.data.contact_saved, true);
      equal(result.data.crm_synced, false);
      equal(result.data.crm_status, "failed");
      equal(t.row().email, "reader@example.com");
    });
  }
});

type ScanOptions = {
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  rateLimitStatus?: number;
  limiterVerdict?: unknown;
};

async function normalScanFixture(run: (test: any) => Promise<void>, completionStatus = 200, opts: ScanOptions = {}) {
  const originalFetch = globalThis.fetch;
  const originalGet = Deno.env.get;
  const calls: Array<{ url: URL; method: string; body: any }> = [];
  Deno.env.get = ((name: string) => ({
    SUPABASE_URL: "https://fixture.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "fixture-server-key",
    DATAFORSEO_LOGIN: "fixture", DATAFORSEO_PASSWORD: "fixture",
    GHL_API_KEY: "fixture-crm-key", GHL_LOCATION_ID: "fixture-location",
    ...(opts.env || {}),
  } as Record<string, string>)[name]) as typeof Deno.env.get;
  globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, body });
    if (url.hostname === "api.dataforseo.com") {
      const result = url.pathname.includes("serp/")
        ? { items: [{ domain: "example.com", rank_absolute: 1 }] }
        : url.pathname.includes("backlinks/")
        ? { rank: 100, backlinks: 100, referring_domains: 80 }
        : { total: { platform: [{ mentions: 2, ai_search_volume: 10 }] } };
      return jsonResponse({ tasks: [{ id: "fixture-task", status_code: 20000, result: [result] }] });
    }
    if (url.hostname === "example.com") {
      if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /", { headers: { "Content-Type": "text/plain" } });
      if (url.pathname === "/llms.txt") return new Response("# Example business", { headers: { "Content-Type": "text/plain" } });
      if (url.pathname === "/sitemap.xml") return new Response("", { headers: { "Content-Type": "application/xml" } });
      return new Response('<title>Example HVAC | Test City</title><meta name="description" content="A complete test description for the example business."><h1>Example HVAC</h1><meta property="og:title" content="Example HVAC"><script type="application/ld+json">{"@type":"Organization"}</script>');
    }
    if (url.hostname === "services.leadconnectorhq.com") return jsonResponse({ contact: { id: "fixture-contact" } });
    equal(url.hostname, "fixture.supabase.co", "Normal scan attempted an unexpected external request");
    if (url.pathname === "/rest/v1/rpc/claim_scan_slot") {
      if (opts.rateLimitStatus) return jsonResponse({ message: "fixture limiter outage" }, opts.rateLimitStatus);
      return jsonResponse(opts.limiterVerdict ?? "ok");
    }
    if (method === "GET") return jsonResponse([]);
    if (method === "PATCH") return jsonResponse({ message: "private completion fixture error" }, completionStatus);
    equal(method, "POST");
    if (url.pathname.endsWith("/scan_results")) return jsonResponse([{ id: "fixture-row", report_url: REPORT_URL }]);
    return jsonResponse([{ id: url.pathname.endsWith("/scan_requests") ? SCAN_ID : "fixture-row" }]);
  }) as typeof fetch;
  try {
    const response = await handler(new Request("https://fixture.supabase.co/functions/v1/submit-scan", {
      method: "POST", headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      body: JSON.stringify(opts.body || { website_url: "https://example.com/", email: "reader@example.com", name: "Test Owner", consent_given: false }),
    }));
    const data = await response.json();
    await run({ response, data, calls });
  } finally {
    globalThis.fetch = originalFetch;
    Deno.env.get = originalGet;
  }
}

Deno.test("normal scans retain scoring and the existing one-step CRM handoff", async () => {
  await normalScanFixture(async ({ response, data, calls }) => {
    equal(response.status, 200);
    equal(data.ai_visibility_score, 54);
    equal(data.agent_readiness_score, 100);
    equal(data.overall_grade, "B");
    equal(data.scan_request_id, SCAN_ID);
    equal(calls.filter((c: any) => c.url.hostname === "api.dataforseo.com").length, 3);
    equal(calls.filter((c: any) => c.url.pathname === "/rest/v1/scan_requests" && c.method === "POST").length, 1);
    const resultWrites = calls.filter((c: any) => c.url.pathname === "/rest/v1/scan_results" && c.method === "POST");
    equal(resultWrites.length, 1);
    equal(resultWrites[0].body.ai_visibility_score, 54);
    const crm = calls.filter((c: any) => c.url.hostname === "services.leadconnectorhq.com");
    equal(crm.length, 1);
    equal(crm[0].body.firstName, "Test");
    equal(crm[0].body.lastName, "Owner");
    equal(crm[0].body.tags, ["ai-scanner-lead", "scan-report"]);
  });
});

Deno.test("normal scan completion failures cannot return a successful, non-unlockable scan", async () => {
  await normalScanFixture(async ({ response, data, calls }) => {
    equal(response.status, 500);
    assert(!data.success);
    assert(!("scan_request_id" in data));
    assert(!JSON.stringify(data).includes("private completion fixture error"));
    equal(calls.filter((c: any) => c.url.hostname === "services.leadconnectorhq.com").length, 0);
  }, 500);
});

Deno.test("the report link is returned only after unlock and only as a Leedly report URL", async () => {
  const cases: Array<[string | null, string | null]> = [
    [null, null],
    ["https://evil.example/r/7a1d2b30-5c4e-4f6a-9b8c-0d1e2f3a4b5c", null],
    ["https://report.leedly.com/r/not-a-scan", null],
  ];
  for (const [stored, expected] of cases) {
    await fixture({ reportUrl: stored }, async (t) => {
      const result = await t.request(unlock());
      equal(result.status, 200);
      equal(result.data.report_url, expected);
    });
  }
  await fixture({ resultsThrow: true }, async (t) => {
    const result = await t.request(unlock());
    equal(result.status, 200, "A failed report-link read must not fail the unlock");
    equal(result.data.contact_saved, true);
    equal(result.data.report_url, null);
  });
  await fixture({ row: { id: SCAN_ID, normalized_domain: "example.com", status: "complete", email: "owner@example.com" } }, async (t) => {
    const result = await t.request(unlock());
    equal(result.status, 409);
    assert(!JSON.stringify(result.data).includes("report.leedly.com"), "A blocked unlock must not leak the report link");
  });
});

Deno.test("CRM gets no report field or scan-report tag without a valid report link", async () => {
  for (const stored of [null, "https://evil.example/r/7a1d2b30-5c4e-4f6a-9b8c-0d1e2f3a4b5c"]) {
    await fixture({ crm: true, reportUrl: stored }, async (t) => {
      const result = await t.request(unlock());
      equal(result.data.crm_synced, true);
      const crm = t.calls.filter((c: any) => c.url.hostname === "services.leadconnectorhq.com");
      equal(crm[0].body.tags, ["ai-scanner-lead"]);
      assert(!crm[0].body.customFields.some((f: any) => f.key === "scan_report_url"));
    });
  }
});

const GATEWAY_SECRET = "fixture-gateway-secret-0123456789abcdef";
const limiterIds = (calls: any[]) => calls
  .filter((c) => c.url.pathname === "/rest/v1/rpc/claim_scan_slot" && c.method === "POST")
  .map((c) => c.body.p_ip);

Deno.test("the limiter counts the Cloudflare client IP, never a caller-written x-forwarded-for", async () => {
  await normalScanFixture(async ({ response, calls }) => {
    equal(response.status, 200);
    equal(limiterIds(calls), ["69.243.71.111"]);
  }, 200, { headers: { "x-forwarded-for": "1.2.3.4, 69.243.71.111", "cf-connecting-ip": "69.243.71.111" } });
});

Deno.test("a limiter outage refuses the scan before any paid call", async () => {
  await normalScanFixture(async ({ response, data, calls }) => {
    equal(response.status, 503);
    assert(!data.success);
    equal(calls.filter((c: any) => c.url.hostname === "api.dataforseo.com").length, 0);
    equal(calls.filter((c: any) => c.url.pathname === "/rest/v1/scan_requests").length, 0);
  }, 200, { rateLimitStatus: 500, headers: { "cf-connecting-ip": "69.243.71.111" } });
});

Deno.test("MCP gateway calls: forwarded IP, scores only without consent, report link returned", async () => {
  await normalScanFixture(async ({ response, data, calls }) => {
    equal(response.status, 200);
    equal(limiterIds(calls), ["mcp:203.0.113.9"]);
    equal(calls.filter((c: any) => c.url.hostname === "services.leadconnectorhq.com").length, 0, "No consent, no CRM contact");
    const req = calls.find((c: any) => c.url.pathname === "/rest/v1/scan_requests" && c.method === "POST");
    equal(req.body.email, null, "No consent, no stored email");
    equal(data.report_url, REPORT_URL);
  }, 200, {
    env: { MCP_GATEWAY_SECRET: GATEWAY_SECRET, TEAM_ALLOWLIST_IPS: "203.0.113.9" },
    headers: { "x-leedly-gateway-key": GATEWAY_SECRET, "x-leedly-client-ip": "203.0.113.9", "cf-connecting-ip": "2a06:98c0:3600::103" },
    body: { website_url: "example.com", email: "owner@example.com", lead_source: "mcp" },
  });
});

Deno.test("MCP gateway calls with email and consent become a src-mcp contact", async () => {
  await normalScanFixture(async ({ response, calls }) => {
    equal(response.status, 200);
    const crm = calls.filter((c: any) => c.url.hostname === "services.leadconnectorhq.com");
    equal(crm.length, 1);
    equal(crm[0].body.tags, ["ai-scanner-lead", "src-mcp", "scan-report"]);
  }, 200, {
    env: { MCP_GATEWAY_SECRET: GATEWAY_SECRET },
    headers: { "x-leedly-gateway-key": GATEWAY_SECRET, "x-leedly-client-ip": "203.0.113.9" },
    body: { website_url: "example.com", email: "owner@example.com", consent_given: true, lead_source: "mcp" },
  });
});

Deno.test("without the gateway secret, mcp source, forwarded IP and report link are all ignored", async () => {
  await normalScanFixture(async ({ response, data, calls }) => {
    equal(response.status, 200);
    equal(limiterIds(calls), ["69.243.71.111"]);
    assert(!("report_url" in data), "Web scans keep the email unlock gate");
    const crm = calls.filter((c: any) => c.url.hostname === "services.leadconnectorhq.com");
    equal(crm[0].body.tags, ["ai-scanner-lead", "scan-report"]);
  }, 200, {
    env: { MCP_GATEWAY_SECRET: GATEWAY_SECRET },
    headers: { "x-leedly-gateway-key": "wrong-secret-wrong-secret-wrong-secr", "x-leedly-client-ip": "203.0.113.9", "cf-connecting-ip": "69.243.71.111" },
    body: { website_url: "example.com", email: "owner@example.com", consent_given: true, lead_source: "mcp" },
  });
});

Deno.test("the limiter is one atomic claim with the right caps, and never a check-then-insert", async () => {
  await normalScanFixture(async ({ response, calls }) => {
    equal(response.status, 200);
    const claims = calls.filter((c: any) => c.url.pathname === "/rest/v1/rpc/claim_scan_slot");
    equal(claims.length, 1);
    equal(claims[0].body, { p_ip: "69.243.71.111", p_domain: "example.com", p_ip_per_hour: 15, p_ip_per_day: 60, p_domain_per_day: 6 });
    equal(calls.filter((c: any) => c.url.pathname === "/rest/v1/rate_limits").length, 0, "No direct rate_limits reads or writes");
  }, 200, { headers: { "cf-connecting-ip": "69.243.71.111" } });
});

for (const [verdict, needle] of [["ip_limit", "Too many scans"], ["domain_limit", "already scanned"]]) {
  Deno.test(`a ${verdict} verdict returns 429 before any paid call or stored scan`, async () => {
    await normalScanFixture(async ({ response, data, calls }) => {
      equal(response.status, 429);
      assert(String(data.error).includes(needle));
      equal(calls.filter((c: any) => c.url.hostname === "api.dataforseo.com").length, 0);
      equal(calls.filter((c: any) => c.url.pathname === "/rest/v1/scan_requests").length, 0);
    }, 200, { limiterVerdict: verdict, headers: { "cf-connecting-ip": "69.243.71.111" } });
  });
}

Deno.test("an unexpected limiter verdict fails closed with 503", async () => {
  await normalScanFixture(async ({ response, calls }) => {
    equal(response.status, 503);
    equal(calls.filter((c: any) => c.url.hostname === "api.dataforseo.com").length, 0);
  }, 200, { limiterVerdict: { surprise: true }, headers: { "cf-connecting-ip": "69.243.71.111" } });
});

Deno.test("MCP gateway claims use the gateway IP caps", async () => {
  await normalScanFixture(async ({ calls }) => {
    const claim = calls.find((c: any) => c.url.pathname === "/rest/v1/rpc/claim_scan_slot");
    equal([claim.body.p_ip, claim.body.p_ip_per_hour, claim.body.p_ip_per_day, claim.body.p_domain_per_day], ["mcp:203.0.113.9", 60, 150, 6]);
  }, 200, {
    env: { MCP_GATEWAY_SECRET: GATEWAY_SECRET },
    headers: { "x-leedly-gateway-key": GATEWAY_SECRET, "x-leedly-client-ip": "203.0.113.9" },
    body: { website_url: "example.com", lead_source: "mcp" },
  });
});
