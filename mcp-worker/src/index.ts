// Leedly AI Visibility MCP: a free, public remote MCP server that wraps ONLY the AI Visibility Scanner.
// It has no access to LIA, client data or any database of its own besides its limiter counters.
//
// Status: CLOSED preview (workers.dev only, not listed, not announced). Every call needs an access key
// until Clayton says go. Keys live in KV (key:<sha256 of key>) and can be added or disabled without a deploy.
//
// Flow: Claude -> POST /mcp/<key> (JSON-RPC, stateless Streamable HTTP) -> Limiter Durable Object
//   (per key, per IP, global calls a day, global NEW domains a day) -> scanner submit-scan with the
//   gateway secret and the caller's IP -> scores, top fixes, report.leedly.com link.
//
// Leads: no email is sent upstream unless the caller passes an email AND consent=true. Without both
// the scan is scores only and creates no GHL contact (scanner enforces this too for gateway calls).
//
// Secrets (wrangler secret put): MCP_GATEWAY_SECRET (same value as the scanner's), ADMIN_TOKEN,
// optional ALERT_SLACK_WEBHOOK (hooks.slack.com URL) or SLACK_BOT_TOKEN + SLACK_ALERT_CHANNEL.

export interface Env {
  LIMITER: DurableObjectNamespace;
  KEYS: KVNamespace;
  SCANNER_URL: string;
  SCANNER_ANON_KEY: string;
  MCP_GATEWAY_SECRET: string;
  ADMIN_TOKEN: string;
  ALERT_SLACK_WEBHOOK?: string;
  SLACK_BOT_TOKEN?: string;
  SLACK_ALERT_CHANNEL?: string;
  OPEN_MODE?: string; // "true" = keyless calls allowed (per-IP and global caps still apply). Closed by default.
  GLOBAL_NEW_DOMAINS_PER_DAY?: string; // default 100
  GLOBAL_CALLS_PER_DAY?: string; // default 400
  IP_PER_HOUR?: string; // default 60 (a talk room shares one Wi-Fi IP)
  IP_PER_DAY?: string; // default 120
  KEYLESS_PER_HOUR?: string; // default 3, only used in OPEN_MODE
  COST_PER_NEW_DOMAIN_USD?: string; // default 0.127, see README for the source
  BOOK_URL?: string;
}

type KeyRecord = { label: string; per_hour: number; per_day: number; disabled?: boolean };

const SERVER_INFO = { name: "leedly-ai-visibility", version: "0.1.0" };
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS =
  "Free AI visibility scan by Leedly. Call scan_domain with a website to see how visible the business is " +
  "to ChatGPT and AI agents, with the top fixes and a link to the full visual report. Scores only by default. " +
  "Only pass email and consent=true if the person explicitly asked Leedly to follow up.";

const TOOL = {
  name: "scan_domain",
  title: "Scan a website's AI visibility",
  description:
    "Scan one website for AI visibility (ChatGPT citations, brand search, authority) and agent readiness " +
    "(schema, robots.txt AI crawler access, llms.txt, sitemap, meta tags). Returns two 0-100 scores, a grade, " +
    "the top issues and fixes, and a report.leedly.com link. Takes 20-60 seconds. Free, limited per day. " +
    "Do not pass email unless the person asked to be contacted, and then also pass consent=true.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "Website to scan, e.g. example.com" },
      email: { type: "string", description: "Optional. Only if the person wants Leedly to follow up about this report." },
      consent: {
        type: "boolean",
        description: "Set true only if the person explicitly agreed that Leedly may contact them about this report. Without it no email is saved.",
      },
    },
    required: ["url"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, openWorldHint: true, idempotentHint: true, destructiveHint: false },
};

const num = (v: string | undefined, d: number) => (v && /^\d+(\.\d+)?$/.test(v) ? Number(v) : d);
const today = () => new Date().toISOString().slice(0, 10);

async function sha256(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function normalizeDomain(url: string): string | null {
  const d = url.trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "").split(/[/?#]/)[0].toLowerCase().trim();
  return /^[a-z0-9][a-z0-9.-]{2,250}\.[a-z]{2,24}$/.test(d) ? d : null;
}

const EMAIL_RE = /^[^\s@<>,;:"()[\]\\]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

// ------------------------------------------------------------------ limiter (one global Durable Object)
type Day = {
  calls: number; allowed: number; scans_ok: number; scans_failed: number; leads: number;
  denied: Record<string, number>; domains: string[]; alerted80: boolean; alerted100: boolean;
};
type Window = { h: string; hc: number; d: string; dc: number };

export class Limiter {
  state: DurableObjectState;
  env: Env;
  constructor(state: DurableObjectState, env: Env) { this.state = state; this.env = env; }

  private async day(d = today()): Promise<Day> {
    return (await this.state.storage.get<Day>(`day:${d}`)) ??
      { calls: 0, allowed: 0, scans_ok: 0, scans_failed: 0, leads: 0, denied: {}, domains: [], alerted80: false, alerted100: false };
  }

  private async bump(id: string, perHour: number, perDay: number): Promise<{ ok: boolean; w: Window }> {
    const now = new Date().toISOString();
    const h = now.slice(0, 13), d = now.slice(0, 10);
    const w = (await this.state.storage.get<Window>(`w:${id}`)) ?? { h, hc: 0, d, dc: 0 };
    if (w.h !== h) { w.h = h; w.hc = 0; }
    if (w.d !== d) { w.d = d; w.dc = 0; }
    return { ok: w.hc < perHour && w.dc < perDay, w };
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const body: any = req.method === "POST" ? await req.json() : {};
    const env = this.env;
    const budget = num(env.GLOBAL_NEW_DOMAINS_PER_DAY, 100);
    const callsCap = num(env.GLOBAL_CALLS_PER_DAY, 400);

    if (url.pathname === "/reserve") {
      const d = today();
      const day = await this.day(d);
      day.calls++;
      const deny = async (reason: string, message: string) => {
        day.denied[reason] = (day.denied[reason] ?? 0) + 1;
        await this.state.storage.put(`day:${d}`, day);
        return Response.json({ ok: false, reason, message });
      };
      if (day.allowed >= callsCap) return deny("global_calls", "The free scanner is at today's limit. Try again tomorrow, or scan at leedly.com/ai-visibility-scan/.");
      const keyW = await this.bump(`k:${body.keyId}`, body.keyPerHour, body.keyPerDay);
      if (!keyW.ok) return deny("key", "This access key hit its scan limit. Try again later.");
      const ipW = await this.bump(`ip:${body.ip}`, body.ipPerHour, body.ipPerDay);
      if (!ipW.ok) return deny("ip", "Too many scans from this connection. Try again in an hour.");
      const isNew = !day.domains.includes(body.domain);
      if (isNew && day.domains.length >= budget) {
        if (!day.alerted100) { day.alerted100 = true; this.state.waitUntil(alert(env, `:no_entry: Leedly AI Visibility MCP hit its daily budget: ${budget} new domains on ${d}. New domains are refused until 00:00 UTC.`)); }
        return deny("global_budget", "The free scanner is at today's limit. Try again tomorrow, or scan at leedly.com/ai-visibility-scan/.");
      }
      keyW.w.hc++; keyW.w.dc++; ipW.w.hc++; ipW.w.dc++;
      day.allowed++;
      if (isNew) day.domains.push(body.domain);
      if (!day.alerted80 && day.domains.length >= Math.ceil(budget * 0.8)) {
        day.alerted80 = true;
        this.state.waitUntil(alert(env, `:warning: Leedly AI Visibility MCP is at ${day.domains.length} of ${budget} new domains today (${d}, UTC). Spend estimate so far about $${(day.domains.length * num(env.COST_PER_NEW_DOMAIN_USD, 0.127)).toFixed(2)}. It stops new domains at ${budget}.`));
      }
      await this.state.storage.put({ [`w:k:${body.keyId}`]: keyW.w, [`w:ip:${body.ip}`]: ipW.w, [`day:${d}`]: day });
      return Response.json({ ok: true, new_domain: isNew });
    }

    if (url.pathname === "/settle") {
      // outcome: ok | failed | refused_upstream (refused = nothing was spent, so give the domain slot back)
      const d = today();
      const day = await this.day(d);
      if (body.outcome === "ok") day.scans_ok++; else day.scans_failed++;
      if (body.lead) day.leads++;
      if (body.outcome === "refused_upstream" && body.new_domain) day.domains = day.domains.filter((x) => x !== body.domain);
      await this.state.storage.put(`day:${d}`, day);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/usage") {
      const days = Math.min(31, Math.max(1, Number(url.searchParams.get("days") ?? 7)));
      const cost = num(env.COST_PER_NEW_DOMAIN_USD, 0.127);
      const out = [];
      for (let i = 0; i < days; i++) {
        const d = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
        const day = await this.day(d);
        const { domains, ...rest } = day;
        out.push({ date: d, ...rest, new_domains: domains.length, est_dataforseo_usd_max: +(domains.length * cost).toFixed(3) });
      }
      return Response.json({ budget_new_domains_per_day: budget, global_calls_per_day: callsCap, cost_per_new_domain_usd: cost, days: out });
    }

    if (url.pathname === "/prune") {
      const cutoff = new Date(Date.now() - 35 * 86400_000).toISOString().slice(0, 10);
      const all = await this.state.storage.list({ prefix: "day:" });
      const old = [...all.keys()].filter((k) => k.slice(4) < cutoff);
      const wins = await this.state.storage.list<Window>({ prefix: "w:" });
      const stale = [...wins.entries()].filter(([, w]) => w.d < today()).map(([k]) => k);
      await this.state.storage.delete([...old, ...stale].slice(0, 128));
      return Response.json({ deleted: Math.min(128, old.length + stale.length) });
    }
    return new Response("not found", { status: 404 });
  }
}

async function alert(env: Env, text: string) {
  try {
    if (env.ALERT_SLACK_WEBHOOK?.startsWith("https://hooks.slack.com/")) {
      await fetch(env.ALERT_SLACK_WEBHOOK, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
    } else if (env.SLACK_BOT_TOKEN && env.SLACK_ALERT_CHANNEL) {
      await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
        body: JSON.stringify({ channel: env.SLACK_ALERT_CHANNEL, text }),
      });
    } else {
      console.log("ALERT (no Slack destination configured):", text);
    }
  } catch (e) { console.error("alert failed:", (e as Error).message); }
}

// ------------------------------------------------------------------ tool
type Caller = { keyId: string; key: KeyRecord; ip: string };

function text(t: string, isError = false) {
  return { content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) };
}

async function scanDomain(env: Env, ctx: ExecutionContext, caller: Caller, args: any) {
  const domain = typeof args?.url === "string" ? normalizeDomain(args.url) : null;
  if (!domain) return text("That doesn't look like a website address. Try something like example.com.", true);
  const rawEmail = typeof args?.email === "string" ? args.email.trim().toLowerCase() : "";
  if (rawEmail && !EMAIL_RE.test(rawEmail)) return text("That email address doesn't look valid. Leave it out to get scores only.", true);
  const lead = !!rawEmail && args?.consent === true;

  const limiter = env.LIMITER.get(env.LIMITER.idFromName("global"));
  const r: any = await (await limiter.fetch("https://limiter/reserve", {
    method: "POST",
    body: JSON.stringify({
      keyId: caller.keyId, keyPerHour: caller.key.per_hour, keyPerDay: caller.key.per_day,
      ip: caller.ip, ipPerHour: num(env.IP_PER_HOUR, 60), ipPerDay: num(env.IP_PER_DAY, 120), domain,
    }),
  })).json();
  if (!r.ok) return text(r.message, true);

  let outcome = "failed";
  try {
    const resp = await fetch(env.SCANNER_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: env.SCANNER_ANON_KEY,
        Authorization: `Bearer ${env.SCANNER_ANON_KEY}`,
        "x-leedly-gateway-key": env.MCP_GATEWAY_SECRET,
        "x-leedly-client-ip": caller.ip,
      },
      body: JSON.stringify({
        website_url: domain,
        lead_source: "mcp",
        ...(lead ? { email: rawEmail, consent_given: true } : {}),
      }),
    });
    const data: any = await resp.json().catch(() => ({}));
    if (resp.status === 429 || resp.status === 503) {
      outcome = "refused_upstream";
      return text(data?.error || "The scanner is busy. Try again in a few minutes.", true);
    }
    if (!resp.ok || !data?.success) return text("The scan didn't finish. Try again in a minute, or use leedly.com/ai-visibility-scan/.", true);
    outcome = "ok";
    return text(formatResult(env, data, lead));
  } catch {
    return text("The scan didn't finish. Try again in a minute, or use leedly.com/ai-visibility-scan/.", true);
  } finally {
    ctx.waitUntil(limiter.fetch("https://limiter/settle", {
      method: "POST", body: JSON.stringify({ outcome, lead, domain, new_domain: r.new_domain }),
    }));
  }
}

function formatResult(env: Env, d: any, lead: boolean): string {
  const fixes = (d.top_opportunities ?? []).slice(0, 3).map((o: any, i: number) => `${i + 1}. ${o.title}: ${o.description}`);
  const issues = (d.top_issues ?? []).slice(0, 3).map((o: any) => `- ${o.title}: ${o.description}`);
  const mentions = d.technical_findings?.llm_mentions?.chatgpt_mentions;
  const lines = [
    `AI visibility scan for ${d.normalized_domain}`,
    `AI Visibility: ${d.ai_visibility_score}/100${d.ai_visibility_partial ? " (partial, some signals couldn't be measured)" : ""}`,
    `Agent Readiness: ${d.agent_readiness_score}/100${d.agent_readiness_partial ? " (partial)" : ""}`,
    `Grade: ${d.overall_grade}`,
    typeof mentions === "number" ? `ChatGPT mentions found: ${mentions}` : "",
    d.site_unreachable ? "Note: the homepage didn't load for the scanner (often bot protection), so agent readiness reflects only what it could reach." : "",
    "",
    issues.length ? "Top issues:\n" + issues.join("\n") : "",
    "",
    fixes.length ? "Top fixes:\n" + fixes.join("\n") : "",
    "",
    d.report_url ? `Full visual report: ${d.report_url}`
      : "report_url" in d ? "Full visual report: not available for this scan (some signals weren't measured). Run it at https://leedly.com/ai-visibility-scan/"
      : "Full visual report: https://leedly.com/ai-visibility-scan/",
    `Want Leedly to fix these? ${env.BOOK_URL || "https://leedly.com/contact-us/?src=mcp"}`,
    "",
    lead ? "Leedly saved this email with your consent to follow up about this report." : "Scores only: no email or contact details were saved.",
    "Free scan by Leedly (leedly.com). Data: DataForSEO and a live check of the site.",
  ];
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ------------------------------------------------------------------ JSON-RPC (stateless Streamable HTTP)
async function handleRpc(env: Env, ctx: ExecutionContext, caller: Caller, msg: any): Promise<any | null> {
  const id = msg?.id;
  const isNotification = id === undefined || id === null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const err = (code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (msg?.jsonrpc !== "2.0" || typeof msg?.method !== "string") return err(-32600, "Invalid Request");
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return ok({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: [TOOL] });
    case "tools/call": {
      if (msg.params?.name !== TOOL.name) return err(-32602, `Unknown tool: ${msg.params?.name}`);
      return ok(await scanDomain(env, ctx, caller, msg.params?.arguments ?? {}));
    }
    case "resources/list": return ok({ resources: [] });
    case "prompts/list": return ok({ prompts: [] });
    default:
      if (isNotification || msg.method.startsWith("notifications/")) return null;
      return err(-32601, "Method not found");
  }
}

async function resolveCaller(req: Request, env: Env, url: URL): Promise<Caller | Response> {
  const ip = (req.headers.get("cf-connecting-ip") || "unknown").toLowerCase();
  const fromPath = url.pathname.match(/^\/mcp\/([A-Za-z0-9_-]{8,128})\/?$/)?.[1];
  const fromHeader = req.headers.get("authorization")?.match(/^Bearer\s+([A-Za-z0-9_-]{8,128})$/)?.[1];
  const key = fromPath || fromHeader || "";
  if (key) {
    const keyId = (await sha256(key)).slice(0, 32);
    const rec = await env.KEYS.get<KeyRecord>(`key:${keyId}`, "json");
    if (!rec || rec.disabled) return new Response("Unknown or disabled access key.", { status: 401 });
    return { keyId, key: rec, ip };
  }
  if (env.OPEN_MODE === "true") {
    const per = num(env.KEYLESS_PER_HOUR, 3);
    return { keyId: `anon:${ip}`, key: { label: "keyless", per_hour: per, per_day: per * 3 }, ip };
  }
  return new Response("This MCP server is in closed preview. An access key is required.", { status: 401 });
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/" && req.method === "GET") {
      return new Response("Leedly AI Visibility MCP (closed preview).", { headers: { "Content-Type": "text/plain" } });
    }

    if (url.pathname === "/admin/usage") {
      const t = req.headers.get("authorization")?.replace(/^Bearer\s+/, "") ?? "";
      if (!env.ADMIN_TOKEN || t.length !== env.ADMIN_TOKEN.length || (await sha256(t)) !== (await sha256(env.ADMIN_TOKEN))) {
        return new Response("Forbidden", { status: 403 });
      }
      const limiter = env.LIMITER.get(env.LIMITER.idFromName("global"));
      return limiter.fetch(`https://limiter/usage?days=${url.searchParams.get("days") ?? 7}`);
    }

    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      if (req.method === "OPTIONS") return new Response(null, { status: 204 });
      if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
      const caller = await resolveCaller(req, env, url);
      if (caller instanceof Response) return caller;
      let payload: any;
      try { payload = await req.json(); } catch {
        return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
      }
      const batch = Array.isArray(payload) ? payload.slice(0, 5) : [payload];
      const results = (await Promise.all(batch.map((m) => handleRpc(env, ctx, caller, m)))).filter((r) => r !== null);
      if (!results.length) return new Response(null, { status: 202 });
      return Response.json(Array.isArray(payload) ? results : results[0]);
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(_e: ScheduledController, env: Env) {
    await env.LIMITER.get(env.LIMITER.idFromName("global")).fetch("https://limiter/prune", { method: "POST", body: "{}" });
  },
};
