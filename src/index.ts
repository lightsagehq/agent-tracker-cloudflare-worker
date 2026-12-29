/**
 * Lightsage Cloudflare Worker: one Worker in front of your site for Agent
 * Analytics and the Lightsage Gateway.
 *
 * For each request it
 *   1. records the visit in Lightsage (LIGHTSAGE_API_KEY, or LIGHTSAGE_SITE_KEY alone),
 *   2. when the Gateway is set up (LIGHTSAGE_SITE_KEY), sends a likely agent's
 *      request to the Gateway and returns its answer,
 *   3. otherwise serves your site: ORIGIN_URL if set, or the route's own origin,
 *      counting sign-ups by people who came from an AI agent.
 *
 * Tracking and the Gateway never break the site: if either fails, the page is
 * served as usual.
 */
import { trackRequest } from "@lightsage/agent-tracker/cloudflare";
import { gatewayResponse, recordVisit, signUpResponse, withSignUps } from "@lightsage/gateway/cloudflare";
import { VERSION_HEADER, WORKER_VERSION } from "./version.ts";

export interface Env {
  /** Agent Analytics API key. */
  LIGHTSAGE_API_KEY?: string;
  /** The older name for LIGHTSAGE_API_KEY, still read. */
  SAPIENT_API_KEY?: string;
  /** Overrides the tracking source label (default cloudflare_worker). */
  SAPIENT_TRACKING_SOURCE?: string;
  /** Where your site is served from. Leave unset when the Worker runs on a route in front of it. */
  ORIGIN_URL?: string;
  /** "true" keeps the visitor's Host header and connects to ORIGIN_URL's hostname. */
  RESOLVE_OVERRIDE?: string;
  /** Gateway site key (lsk_…). Set it to run the Gateway. */
  LIGHTSAGE_SITE_KEY?: string;
  /** Paid paths the Gateway guards, comma-separated (e.g. "/premium/,/reports/"). */
  LIGHTSAGE_PROTECT?: string;
  /** "false" stops recording visits with the site key. */
  LIGHTSAGE_TRACK_VISITS?: string;
  /** "serve" opens paid paths, free, while a payment can't be checked. Otherwise they answer 503. */
  LIGHTSAGE_PROTECT_WHEN_DOWN?: string;
  /** Overrides the Gateway service URL. */
  LIGHTSAGE_GATEWAY_URL?: string;
  /** Overrides where sign-ups are reported. */
  LIGHTSAGE_API_URL?: string;
}

/** Marks the request this Worker sends on to the route's origin, so it is never handled twice. */
const PASSED = "x-lightsage-forwarder";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // If this Worker throws, Cloudflare sends the visitor on to the route's own site.
    ctx.passThroughOnException();
    try {
      // Our own request to the origin, seen again only when the route sends it back here.
      if (request.headers.get(PASSED) === "passed") return await fetch(request);

      const waitUntil = ctx.waitUntil.bind(ctx);
      const signUp = signUpResponse(request, env, ctx);
      if (signUp) return signUp;

      const apiKey = env.LIGHTSAGE_API_KEY || env.SAPIENT_API_KEY;
      let tracked = false;
      try {
        if (apiKey) {
          tracked = true;
          trackRequest(
            {
              apiKey,
              ...(env.SAPIENT_TRACKING_SOURCE ? { trackingSource: env.SAPIENT_TRACKING_SOURCE as "cloudflare_worker" } : {}),
            },
            request,
            waitUntil,
          );
        } else {
          tracked = recordVisit(request, env, ctx);
        }
      } catch {
        // Tracking never breaks the site.
      }

      if (env.LIGHTSAGE_SITE_KEY) {
        try {
          // tracked: this Worker already recorded the visit, so the Gateway does not record it again.
          const answer = await gatewayResponse(request, env, { tracked });
          if (answer) {
            // Lightsage's own check of the install, which also asks how old this copy is.
            if (new URL(request.url).pathname === "/__gateway/health") answer.headers.set(VERSION_HEADER, WORKER_VERSION);
            return await withSignUps(request, answer, env, ctx);
          }
        } catch {
          // The Gateway fails open: serve the page.
        }
      }

      return await withSignUps(request, await fetchSite(request, env), env, ctx);
    } catch (e) {
      if (e instanceof ConfigError) return new Response(e.message, { status: 500 });
      // On a route with no ORIGIN_URL, Cloudflare can still reach the site without this Worker.
      if (!env.ORIGIN_URL) throw e;
      const message = e instanceof Error ? e.message : "Unknown error";
      return new Response(`Proxy error: ${message}`, { status: 502 });
    }
  },
};

class ConfigError extends Error {}

/**
 * Your site's answer. Its redirects go on to the visitor: following them here would
 * serve the new page at the old address, so search engines never learn it moved.
 */
async function fetchSite(request: Request, env: Env): Promise<Response> {
  const sent = originRequest(request, env);
  const page = await fetch(sent);
  const location = page.headers.get("location");
  if (!env.ORIGIN_URL || !location || page.status < 300 || page.status > 399) return page;

  let target: URL;
  try {
    target = new URL(location, sent.url);
  } catch {
    return page;
  }
  // A redirect to ORIGIN_URL's own host is one to the same page on your domain.
  const visited = new URL(request.url);
  const toOrigin = target.hostname === new URL(env.ORIGIN_URL).hostname;
  if (toOrigin) {
    target.protocol = visited.protocol;
    target.host = visited.host;
    if (!visited.port) target.port = "";
  }
  // Sent back to the page they asked for (http to https on your host, for example),
  // the visitor would loop, so that one is followed here.
  const loops = target.origin + target.pathname + target.search === visited.origin + visited.pathname + visited.search;
  if (loops && !page.headers.has("set-cookie") && (request.method === "GET" || request.method === "HEAD")) {
    return fetch(new Request(originRequest(request, env), { redirect: "follow" }));
  }
  if (!toOrigin || !/^([a-z][a-z0-9+.-]*:)?\/\//i.test(location)) return page;
  const moved = new Response(page.body, page);
  moved.headers.set("location", target.toString());
  return moved;
}

/** The request to send to your site. */
export function originRequest(request: Request, env: Env): Request {
  const url = new URL(request.url);
  if (!env.ORIGIN_URL) {
    // On a workers.dev address there is no site behind the Worker to pass to.
    if (url.hostname.endsWith(".workers.dev")) {
      throw new ConfigError("Set ORIGIN_URL, or add a route for your site's domain (example.com/*).");
    }
    // On a route, a fetch to the same host goes to the origin, not back to this Worker.
    const passed = new Request(request);
    passed.headers.set(PASSED, "passed");
    return passed;
  }

  let origin: URL;
  try {
    origin = new URL(env.ORIGIN_URL);
  } catch {
    throw new ConfigError("Invalid ORIGIN_URL configuration");
  }
  if (!origin.hostname) throw new ConfigError("Invalid ORIGIN_URL configuration");

  const init: RequestInit = { method: request.method, headers: request.headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD" && request.body != null) {
    init.body = request.body;
    // Needed outside Workers (Node) to send a streamed body; Workers ignore it.
    (init as RequestInit & { duplex?: string }).duplex = "half";
  }

  if (env.RESOLVE_OVERRIDE === "true") {
    // Keep the visitor's URL and Host header; connect to ORIGIN_URL's host instead.
    return new Request(request.url, { ...init, cf: { resolveOverride: origin.hostname } } as RequestInit);
  }
  url.hostname = origin.hostname;
  url.protocol = origin.protocol;
  url.port = origin.port;
  return new Request(url.toString(), init);
}
