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
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const SID = /^[a-z0-9]{8,24}$/;
const PERSON = /^[0-9a-f]{32}$/;
const DEFAULT_GATEWAY = "https://lightsage-gateway.junliang.workers.dev";
const DEFAULT_API = "https://ls.lightsage.com";
const SETTINGS_TTL_MS = 5 * 60_000;
const SETTINGS_RETRY_MS = 30_000;
/** Waits between tries to report a sign-up, within the 30 seconds a Worker gets after its answer. */
const REPORT_WAITS_MS = [1000, 4000];

export interface SignUpEnv {
  LIGHTSAGE_SITE_KEY?: string;
  LIGHTSAGE_GATEWAY_URL?: string;
  /** Overrides where sign-ups are reported. */
  LIGHTSAGE_API_URL?: string;
}

/** One person's arrival from one agent's link. `person` tells apart people who were given the same link. */
interface Visit {
  sid: string;
  person: string;
}

function readVisit(request: Request): Visit | null {
  const found = (request.headers.get("cookie") || "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${VISIT_COOKIE}=`));
  const [sid, person] = found?.slice(VISIT_COOKIE.length + 1).split(".") ?? [];
  return sid && person && SID.test(sid) && PERSON.test(person) ? { sid, person } : null;
}

/** Keeps the visit for the whole site: www.example.com shares it with example.com and app.example.com. */
function withVisit(response: Response, visit: Visit, url: URL): Response {
  const domain = url.hostname.replace(/^www\./, "");
  const parts = [`${VISIT_COOKIE}=${visit.sid}.${visit.person}`, `Max-Age=${MAX_AGE_SECONDS}`, "Path=/", "HttpOnly", "SameSite=Lax"];
  if (domain.includes(".")) parts.push(`Domain=${domain}`);
  if (url.protocol === "https:") parts.push("Secure");
  const out = new Response(response.body, response);
  out.headers.append("set-cookie", parts.join("; "));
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

/**
 * Tells Lightsage about a sign-up, trying again if it doesn't answer. The event
 * id is the same every time for one person's visit, so however often it is sent
 * (a reload, two requests at once, a retry) it counts once.
 */
async function report(request: Request, env: SignUpEnv, visit: Visit, page: URL): Promise<void> {
  const api = (env.LIGHTSAGE_API_URL || DEFAULT_API).replace(/\/$/, "");
  const body = JSON.stringify({
    event_id: `signup-${visit.sid}-${visit.person}`,
    event_name: "signup.completed",
    event_label: "Signed up",
    event_stage: "completed",
    host: page.hostname,
    path: page.pathname.slice(0, 2000),
    user_agent: request.headers.get("user-agent")?.slice(0, 1000),
    tracking_source: "cloudflare_worker",
    gateway_session: visit.sid,
  });
  for (let attempt = 0; ; attempt++) {
    let problem: string;
    try {
      const res = await fetch(`${api}/api/v1/agent-tracking/conversion`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": env.LIGHTSAGE_SITE_KEY! },
        body,
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) return;
      problem = String(res.status);
      // Our own mistake, which another try would repeat.
      if (res.status < 500 && res.status !== 429) attempt = REPORT_WAITS_MS.length;
    } catch (e) {
      problem = e instanceof Error ? e.message : "no answer";
    }
    if (attempt >= REPORT_WAITS_MS.length) return console.warn(`[lightsage] sign-up not recorded: ${problem}`);
    await new Promise((resolve) => setTimeout(resolve, REPORT_WAITS_MS[attempt]));
  }
}

/** The answer to the site's own `fetch("/__lightsage/sign-up", { method: "POST" })`, or null for any other request. */
export function signUpRequest(request: Request, env: SignUpEnv, waitUntil: (p: Promise<unknown>) => void): Response | null {
  const url = new URL(request.url);
  if (!env.LIGHTSAGE_SITE_KEY || url.pathname !== SIGN_UP_PATH) return null;
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  // Another site's page can't count sign-ups here.
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return new Response(null, { status: 403 });
  const visit = readVisit(request);
  if (visit) waitUntil(report(request, env, visit, url));
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/** The site's page, with the visit kept or the sign-up counted when either applies. */
export async function followVisit(request: Request, response: Response, env: SignUpEnv, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  if (!env.LIGHTSAGE_SITE_KEY || request.method !== "GET") return response;
  if (!(request.headers.get("accept") || "").includes("text/html")) return response;
  const url = new URL(request.url);
  const visit = readVisit(request);
  // Arriving is not signing up, even when the agent's link is to the sign-up page itself.
  const arrived = url.searchParams.get("sid");
  if (arrived && SID.test(arrived)) {
    // The same link opened again is still the same visit.
    const person = visit?.sid === arrived ? visit.person : crypto.randomUUID().replaceAll("-", "");
    return withVisit(response, { sid: arrived, person }, url);
  }
  // A redirect or an error page is not the page people land on after signing up.
  if (visit && response.ok && (await signUpPaths(env)).includes(url.pathname.replace(/\/+$/, ""))) {
    waitUntil(report(request, env, visit, url));
  }
  return response;
}
