import type { Context, Config } from "@netlify/functions";

/* Flight Deck's LeadOcean relay.

   The CRM assistant's LeadOcean calls come through here, so the browser never
   depends on LeadOcean allowing calls from another site. It holds no key of
   its own: each request carries the user's key (kept in their browser) in
   x-leadocean-key, and only the endpoints Flight Deck uses are passed on.
   Every answer carries x-fd-relay, which is how the app knows the relay is
   deployed — without it, the app calls api.leadocean.io directly. */

const UPSTREAM = "https://api.leadocean.io";
const ROUTES: Array<[RegExp, "GET" | "POST"]> = [
  [/^\/v1\/people\/search$/, "POST"],
  [/^\/v1\/people\/enrich$/, "POST"],
  [/^\/v1\/enums\/[a-z_]{2,40}$/, "GET"],
  [/^\/v1\/account$/, "GET"],
  [/^\/v1\/usage$/, "GET"],
];
const MAX_BODY = 200_000;

const reply = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-fd-relay": "1", ...extra },
  });

export default async (req: Request, _context: Context) => {
  if (req.method !== "POST") return reply(405, { success: false, message: "POST only" });

  /* only Flight Deck's own pages */
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin) return reply(403, { success: false, message: "Not allowed from this site" });

  const key = (req.headers.get("x-leadocean-key") || "").trim();
  if (!/^lo_[A-Za-z0-9_-]{8,200}$/.test(key)) return reply(401, { success: false, message: "Missing or malformed LeadOcean API key" });

  const raw = await req.text();
  if (raw.length > MAX_BODY) return reply(413, { success: false, message: "Request too large" });
  let spec: { path?: unknown; body?: unknown };
  try {
    spec = JSON.parse(raw);
  } catch {
    return reply(400, { success: false, message: "Invalid JSON body" });
  }

  const path = typeof spec.path === "string" ? spec.path : "";
  const route = ROUTES.find(([re]) => re.test(path));
  if (!route) return reply(404, { success: false, message: "Not a LeadOcean endpoint Flight Deck uses" });
  const method = route[1];

  let url = UPSTREAM + path;
  const headers: Record<string, string> = { "x-api-key": key, accept: "application/json" };
  let body: string | undefined;
  if (method === "GET") {
    const q = spec.body && typeof spec.body === "object" && !Array.isArray(spec.body) ? (spec.body as Record<string, unknown>) : {};
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v != null && v !== "" && /^[A-Za-z_]{1,40}$/.test(k)) params.set(k, String(v));
    const qs = params.toString();
    if (qs) url += `?${qs}`;
  } else {
    headers["content-type"] = "application/json";
    body = JSON.stringify(spec.body && typeof spec.body === "object" ? spec.body : {});
  }

  /* inside Netlify's 10-second limit, so a slow answer still comes back as JSON */
  let upstream: Response;
  try {
    upstream = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(9_500) });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return reply(timedOut ? 504 : 502, { success: false, message: timedOut ? "LeadOcean took too long to answer" : "Couldn't reach LeadOcean" });
  }

  const text = await upstream.text();
  const extra: Record<string, string> = {};
  const retryAfter = upstream.headers.get("retry-after");
  if (retryAfter) extra["retry-after"] = retryAfter;
  /* LeadOcean answers JSON; anything else (a gateway error page) is wrapped */
  if (!(upstream.headers.get("content-type") || "").includes("json")) return reply(upstream.status, { success: false, message: `LeadOcean answered ${upstream.status}` }, extra);
  return reply(upstream.status, text, extra);
};

export const config: Config = {
  path: "/api/leadocean",
};
