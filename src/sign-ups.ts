/**
 * Sign-ups from AI agents' links. Every link the Gateway gives an agent carries
 * its visit id (`?sid=`). When a person follows one, the Worker keeps the id in
 * a first-party cookie, and when that person signs up it tells Lightsage which
 * agent visit led to it. People who came any other way get no cookie.
 *
 * A sign-up is either a visit to one of the sign-up pages set in Lightsage, or
 * a POST to SIGN_UP_PATH from the site's own code.
 */
export const VISIT_COOKIE = "lightsage_sid";
export const SIGN_UP_PATH = "/__lightsage/sign-up";
/** The visit whose sign-up was already counted, so reloading the page adds nothing. */
const COUNTED_COOKIE = "lightsage_signed_up";
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const SID = /^[a-z0-9]{8,24}$/;
const DEFAULT_GATEWAY = "https://lightsage-gateway.junliang.workers.dev";
const DEFAULT_API = "https://ls.lightsage.com";
const SETTINGS_TTL_MS = 5 * 60_000;
const SETTINGS_RETRY_MS = 30_000;

export interface SignUpEnv {
  LIGHTSAGE_SITE_KEY?: string;
  LIGHTSAGE_GATEWAY_URL?: string;
  /** Overrides where sign-ups are reported. */
  LIGHTSAGE_API_URL?: string;
}

function readCookie(request: Request, name: string): string | null {
  const found = (request.headers.get("cookie") || "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${name}=`));
  const value = found?.slice(name.length + 1);
  return value && SID.test(value) ? value : null;
}

/** A cookie for the whole site: www.example.com shares it with example.com and app.example.com. */
function cookie(name: string, value: string, url: URL): string {
  const domain = url.hostname.replace(/^www\./, "");
  const parts = [`${name}=${value}`, `Max-Age=${MAX_AGE_SECONDS}`, "Path=/", "HttpOnly", "SameSite=Lax"];
  if (domain.includes(".")) parts.push(`Domain=${domain}`);
  if (url.protocol === "https:") parts.push("Secure");
  return parts.join("; ");
}

function withCookies(response: Response, cookies: string[]): Response {
  const out = new Response(response.body, response);
  for (const value of cookies) out.headers.append("set-cookie", value);
  return out;
}

let settings: { key: string; until: number; paths: string[] } | null = null;

/** The sign-up pages set in Lightsage, read at most every five minutes. */
async function signUpPaths(env: SignUpEnv): Promise<string[]> {
  const key = env.LIGHTSAGE_SITE_KEY!;
  const known = settings?.key === key ? settings : null;
  if (known && Date.now() < known.until) return known.paths;
  let next = { key, until: Date.now() + SETTINGS_RETRY_MS, paths: known?.paths ?? [] };
  try {
    const gateway = (env.LIGHTSAGE_GATEWAY_URL || DEFAULT_GATEWAY).replace(/\/$/, "");
    const res = await fetch(`${gateway}/forwarder`, { headers: { "x-lightsage-site-key": key }, signal: AbortSignal.timeout(1000) });
    const body = res.ok ? ((await res.json()) as { signup_paths?: unknown }) : null;
    if (body) {
      const paths = Array.isArray(body.signup_paths) ? body.signup_paths.filter((p): p is string => typeof p === "string") : [];
      next = { key, until: Date.now() + SETTINGS_TTL_MS, paths };
    }
  } catch {
    // Keep the pages it knows and look again soon.
  }
  settings = next;
  return next.paths;
}

async function report(request: Request, env: SignUpEnv, sid: string, page: URL): Promise<void> {
  const api = (env.LIGHTSAGE_API_URL || DEFAULT_API).replace(/\/$/, "");
  const res = await fetch(`${api}/api/v1/agent-tracking/conversion`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": env.LIGHTSAGE_SITE_KEY! },
    body: JSON.stringify({
      event_id: crypto.randomUUID(),
      event_name: "signup.completed",
      event_label: "Signed up",
      event_stage: "completed",
      host: page.hostname,
      path: page.pathname.slice(0, 2000),
      user_agent: request.headers.get("user-agent")?.slice(0, 1000),
      tracking_source: "cloudflare_worker",
      gateway_session: sid,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) console.warn(`[lightsage] sign-up not recorded: ${res.status}`);
}

/** The answer to the site's own `fetch("/__lightsage/sign-up", { method: "POST" })`, or null for any other request. */
export function signUpRequest(request: Request, env: SignUpEnv, waitUntil: (p: Promise<unknown>) => void): Response | null {
  const url = new URL(request.url);
  if (!env.LIGHTSAGE_SITE_KEY || url.pathname !== SIGN_UP_PATH) return null;
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  // Another site's page can't count sign-ups here.
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return new Response(null, { status: 403 });
  const sid = readCookie(request, VISIT_COOKIE);
  const done = new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  if (!sid || readCookie(request, COUNTED_COOKIE) === sid) return done;
  waitUntil(report(request, env, sid, url).catch(() => {}));
  return withCookies(done, [cookie(COUNTED_COOKIE, sid, url)]);
}

/** The site's page, with the visit id kept or the sign-up counted when either applies. */
export async function followVisit(request: Request, response: Response, env: SignUpEnv, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  if (!env.LIGHTSAGE_SITE_KEY || request.method !== "GET") return response;
  if (!(request.headers.get("accept") || "").includes("text/html")) return response;
  const url = new URL(request.url);
  // Arriving is not signing up, even when the agent's link is to the sign-up page itself.
  const arrived = url.searchParams.get("sid");
  if (arrived && SID.test(arrived)) return withCookies(response, [cookie(VISIT_COOKIE, arrived, url)]);
  const sid = readCookie(request, VISIT_COOKIE);
  if (!sid) return response;

  // A redirect or an error page is not the page people land on after signing up.
  if (response.ok && readCookie(request, COUNTED_COOKIE) !== sid) {
    const path = url.pathname.replace(/\/+$/, "");
    if ((await signUpPaths(env)).includes(path)) {
      waitUntil(report(request, env, sid, url).catch(() => {}));
      return withCookies(response, [cookie(COUNTED_COOKIE, sid, url)]);
    }
  }
  return response;
}
