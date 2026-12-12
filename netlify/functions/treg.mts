import type { Context, Config } from "@netlify/functions";

/* Flight Deck's Treg relay.

   Treg (https://treg.to) doesn't take calls straight from a web page, so the
   CRM assistant's Treg calls come through here. It holds no key of its own:
   each request carries the user's Treg key (kept in their browser) in
   x-treg-key. Only the lookups Flight Deck uses are passed on — a person's
   phone, their work email, people by title and company, companies by what
   they are, and companies like one — and every call goes to Treg with a
   spending cap (X-Treg-Route-Max-Cost), so Treg itself refuses anything
   over what the user approved in the app.
   It also reads the balance for the app's credits bar. Treg answers that
   with the account's email too; the email never leaves this relay.
   Every answer carries x-fd-relay, which is how the app knows the relay is
   deployed. */

const UPSTREAM = "https://treg.to";
const ENDPOINTS: Record<string, string[]> = {
  "treg.people.phone.find": ["linkedin_url", "email", "domain", "full_name", "first_name", "last_name"],
  "treg.people.email.find": ["linkedin_url", "domain", "full_name", "first_name", "last_name"],
  "treg.people.search": ["q", "company_domain", "title", "full_name", "country", "location", "limit", "keywords", "cursor"],
  "treg.companies.search": ["q", "name", "industry", "technology", "domain", "country", "limit", "cursor"],
  "treg.companies.similar": ["domain"],
};
const MAX_COST_USD = 2; /* the most one call may reserve, whatever is asked */
const MAX_BODY = 20_000;
const CALL_TIMEOUT_MS = 9_000; /* inside Netlify's 10 seconds */
const READ_TIMEOUT_MS = 4_000;

type Json = Record<string, any>;

const reply = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-fd-relay": "1", ...extra },
  });
const isCode = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(v);

/* only the fields each lookup takes, as plain text */
function clean(endpoint: string, body: unknown): Json {
  const out: Json = {};
  const src = body && typeof body === "object" ? (body as Json) : {};
  for (const k of ENDPOINTS[endpoint]) {
    const v = src[k];
    if (v == null || v === "") continue;
    if (k === "limit") {
      const n = Math.round(Number(v));
      if (n >= 1) out.limit = Math.min(n, 50);
    } else if (k === "keywords") {
      if (Array.isArray(v)) {
        const a = v.map((x) => String(x ?? "").trim().slice(0, 80)).filter(Boolean).slice(0, 10);
        if (a.length) out.keywords = a;
      }
    } else if (k === "title" && Array.isArray(v)) {
      /* several titles, any of which matches */
      const a = v.map((x) => String(x ?? "").trim().slice(0, 120)).filter(Boolean).slice(0, 8);
      if (a.length) out.title = a.length === 1 ? a[0] : a;
    } else if (typeof v === "string" && v.trim()) out[k] = v.trim().slice(0, 500);
  }
  return out;
}
function errorOf(j: any): Json {
  const d = j && typeof j === "object" ? (j.detail && typeof j.detail === "object" ? j.detail : j) : null;
  const code = d && isCode(d.error) ? d.error : "";
  const msg = typeof j?.detail === "string" ? j.detail : typeof d?.message === "string" ? d.message : typeof d?.error === "string" && !code ? d.error : "";
  const bal = Number(d?.balance_micro);
  return { error: code, message: String(msg || "").split("\n")[0].slice(0, 300), ...(Number.isFinite(bal) ? { balanceMicro: Math.round(bal) } : {}) };
}
async function readJson(path: string, headers: Record<string, string>): Promise<{ status: number; j: any }> {
  const r = await fetch(UPSTREAM + path, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  let j: any = null;
  try {
    j = await r.json();
  } catch {
    j = null;
  }
  return { status: r.status, j };
}

async function balance(key: string): Promise<Response> {
  const headers = { "X-Treg-Token": key, accept: "application/json" };
  const me = await readJson("/auth/me", headers);
  if (me.status === 401) return reply(401, { ok: false, error: "bad_key", message: "Treg didn't accept the key" });
  /* a team key names its team; a person's key uses their active team */
  let org: { id: unknown; slug: string } | null = me.status === 200 && me.j?.org_id ? { id: me.j.org_id, slug: me.j.org || "" } : null;
  if (!org) {
    const orgs = await readJson("/orgs", headers);
    if (orgs.status === 401) return reply(401, { ok: false, error: "bad_key", message: "Treg didn't accept the key" });
    const list: any[] = Array.isArray(orgs.j) ? orgs.j : [];
    const chosen = list.find((o) => o?.active) || (list.length === 1 ? list[0] : null);
    if (!chosen)
      return reply(409, {
        ok: false,
        error: list.length ? "ambiguous_team" : "no_team",
        message: list.length ? "This key is in several Treg teams — make a key for Flight Deck on your team page (+ Add agent)" : "This key isn't in a Treg team",
      });
    org = { id: chosen.org_id, slug: chosen.slug || "" };
  }
  if (!/^\d{1,18}$/.test(String(org.id))) return reply(502, { ok: false, error: "bad_answer", message: "Treg answered in a way Flight Deck can't read" });
  const b = await readJson(`/orgs/${org.id}/balance?limit=1`, { ...headers, "X-Treg-Org": String(org.slug || "") });
  if (b.status !== 200 || !b.j) return reply(b.status === 200 ? 502 : b.status, { ok: false, ...errorOf(b.j) });
  const now = Date.now();
  /* what's left of the credit bought, for the bar: blocks still in use */
  const blocks = (Array.isArray(b.j.blocks) ? b.j.blocks : []).filter((x: any) => Number(x?.remaining_micro) > 0 && !(x?.expires_at && Date.parse(x.expires_at) < now));
  const total = blocks.reduce((n: number, x: any) => n + Math.max(0, Math.round(Number(x.amount_micro) || 0)), 0);
  const holds = (Array.isArray(b.j.holds) ? b.j.holds : []).reduce((n: number, x: any) => n + Math.max(0, Math.round(Number(x?.amount_micro) || 0)), 0);
  return reply(200, { ok: true, balanceMicro: Math.round(Number(b.j.balance_micro) || 0), holdsMicro: holds, totalMicro: total });
}

async function call(key: string, spec: Json): Promise<Response> {
  const endpoint = typeof spec.endpoint === "string" ? spec.endpoint : "";
  if (!Object.prototype.hasOwnProperty.call(ENDPOINTS, endpoint)) return reply(404, { ok: false, error: "not_allowed", message: "Not a Treg lookup Flight Deck uses" });
  const cap = Number(spec.maxCostUsd);
  if (!(cap > 0)) return reply(400, { ok: false, error: "no_cap", message: "Every Treg call needs a spending cap" });
  const headers: Record<string, string> = {
    "X-Treg-Token": key,
    accept: "application/json",
    "content-type": "application/json",
    "X-Treg-Route-Max-Cost": String(Math.min(MAX_COST_USD, Math.round(cap * 1e6) / 1e6)),
  };
  /* the same key on a retry: Treg replays the first answer and never charges twice */
  if (typeof spec.idem === "string" && /^[A-Za-z0-9_.:-]{8,120}$/.test(spec.idem)) headers["Idempotency-Key"] = spec.idem;
  let upstream: Response;
  try {
    upstream = await fetch(`${UPSTREAM}/call/${endpoint}`, { method: "POST", headers, body: JSON.stringify(clean(endpoint, spec.body)), redirect: "manual", signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return reply(timedOut ? 504 : 502, { ok: false, error: timedOut ? "slow" : "unreachable", message: timedOut ? "Treg took too long to answer" : "Couldn't reach Treg" });
  }
  const h = (n: string) => upstream.headers.get(n) || "";
  const meta = {
    costMicro: Math.max(0, Math.round(Number(h("x-treg-cost-micro")) || 0)),
    callId: h("x-treg-call-id").slice(0, 80),
    servedBy: h("x-treg-served-by").slice(0, 80),
    outcome: h("x-treg-route-outcome").slice(0, 40),
    replay: !!h("x-treg-idempotent-replay"),
    /* the filters the provider that answered couldn't apply (an industry's keywords, a country) */
    ...(h("x-treg-ignored-filters") ? { ignored: h("x-treg-ignored-filters").slice(0, 200) } : {}),
  };
  let j: any = null;
  try {
    j = await upstream.json();
  } catch {
    j = null;
  }
  const extra: Record<string, string> = h("retry-after") ? { "retry-after": h("retry-after") } : {};
  if (upstream.status >= 300) return reply(upstream.status >= 400 ? upstream.status : 502, { ok: false, ...errorOf(j), ...meta }, extra);
  if (!j || typeof j !== "object") return reply(502, { ok: false, error: "bad_answer", message: "Treg answered in a way Flight Deck can't read", ...meta });
  /* the provider's own raw rows stay behind: the answer is the tidy output */
  const treg = j._treg && typeof j._treg === "object" && JSON.stringify(j._treg).length < 4000 ? j._treg : null;
  return reply(200, { ok: true, output: j.output ?? null, treg, upstreamFailed: h("x-treg-upstream-failed").slice(0, 200), ...meta });
}

export default async (req: Request, _context: Context) => {
  if (req.method !== "POST") return reply(405, { ok: false, error: "post_only", message: "POST only" });
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin) return reply(403, { ok: false, error: "origin", message: "Not allowed from this site" });
  const key = (req.headers.get("x-treg-key") || "").trim();
  if (!/^[A-Za-z0-9._~+/=-]{20,4096}$/.test(key)) return reply(401, { ok: false, error: "no_key", message: "Missing or malformed Treg key" });
  const raw = await req.text();
  if (raw.length > MAX_BODY) return reply(413, { ok: false, error: "too_large", message: "Request too large" });
  let spec: Json;
  try {
    spec = JSON.parse(raw);
  } catch {
    return reply(400, { ok: false, error: "bad_json", message: "Invalid JSON body" });
  }
  if (!spec || typeof spec !== "object") return reply(400, { ok: false, error: "bad_json", message: "Invalid JSON body" });
  try {
    if (spec.op === "balance") return await balance(key);
    if (spec.op === "call") return await call(key, spec);
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return reply(timedOut ? 504 : 502, { ok: false, error: timedOut ? "slow" : "unreachable", message: timedOut ? "Treg took too long to answer" : "Couldn't reach Treg" });
  }
  return reply(404, { ok: false, error: "not_allowed", message: "Not a Treg request Flight Deck makes" });
};

export const config: Config = {
  path: "/api/treg",
};
