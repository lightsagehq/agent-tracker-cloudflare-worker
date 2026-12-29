import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { type Env } from "../src/index.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Call = { url: string; headers: Headers; body: string | null };

/**
 * Stubs every outbound fetch: Agent Analytics records, the Gateway answers with
 * `gateway()`, and anything else is the site, which answers "site page".
 */
function stub(gateway: () => Response = () => new Response("# From the Gateway", { headers: { "content-type": "text/markdown" } }), hosted: string[] = [], signupPaths: string[] = []) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    // Reading where hosted pages live is not a visit, so it is not counted.
    if (req.url.endsWith("/forwarder")) return Response.json({ hosted, signup_paths: signupPaths });
    calls.push({ url: req.url, headers: req.headers, body: req.body ? await req.text() : null });
    if (req.url.includes("/agent-tracking/track")) return Response.json({ ok: true });
    if (req.url.endsWith("/forward")) return gateway();
    if (req.url.includes("/agent-tracking/conversion")) return Response.json({ ok: true });
    return new Response("site page");
  }) as typeof fetch;
  return calls;
}

async function run(request: Request, env: Env) {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} };
  const res = await worker.fetch(request, env, ctx as unknown as ExecutionContext);
  const text = await res.text();
  await Promise.allSettled(pending);
  return { res, text };
}

const tracked = (calls: Call[]) => calls.filter((c) => c.url.includes("/agent-tracking/track"));
const toGateway = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/forward"));
const toSite = (calls: Call[]) => calls.filter((c) => !c.url.includes("/agent-tracking/track") && !c.url.endsWith("/forward"));

const agent = (url = "https://example.com/pricing") => new Request(url, { headers: { "user-agent": "Claude-User/1.0", "cf-connecting-ip": "203.0.113.9" } });
const person = (url = "https://example.com/pricing") =>
  new Request(url, { headers: { "user-agent": "Mozilla/5.0 Chrome/131", "sec-fetch-mode": "navigate", accept: "text/html" } });

test("tracking only: the visit is recorded and the site is served from ORIGIN_URL", async () => {
  const calls = stub();
  const { text } = await run(agent(), { LIGHTSAGE_API_KEY: "key", ORIGIN_URL: "https://acme.framer.website" });
  assert.equal(text, "site page");
  assert.equal(tracked(calls).length, 1);
  assert.equal(tracked(calls)[0].headers.get("x-api-key"), "key");
  assert.equal(JSON.parse(tracked(calls)[0].body!).tracking_source, "cloudflare_worker");
  assert.equal(toGateway(calls).length, 0);
  assert.equal(toSite(calls)[0].url, "https://acme.framer.website/pricing");
});

test("the older key name SAPIENT_API_KEY still records visits", async () => {
  const calls = stub();
  await run(person(), { SAPIENT_API_KEY: "old-key", ORIGIN_URL: "https://acme.framer.website" });
  assert.equal(tracked(calls)[0]?.headers.get("x-api-key"), "old-key");
});

test("with a Gateway site key, an agent gets the Gateway's answer and the visit is recorded once", async () => {
  const calls = stub();
  const { text } = await run(agent(), { LIGHTSAGE_API_KEY: "key", LIGHTSAGE_SITE_KEY: "lsk_test", ORIGIN_URL: "https://acme.framer.website" });
  assert.equal(text, "# From the Gateway");
  assert.equal(tracked(calls).length, 1);
  const [forward] = toGateway(calls);
  assert.equal(forward.headers.get("x-lightsage-site-key"), "lsk_test");
  assert.equal(forward.headers.get("x-lightsage-forwarded-url"), "https://example.com/pricing");
  assert.equal(forward.headers.get("x-lightsage-client-ip"), "203.0.113.9");
  // The Worker recorded the visit, so the Gateway is told not to record it again.
  assert.equal(forward.headers.get("x-lightsage-tracked"), "1");
  assert.equal(toSite(calls).length, 0);
});

test("with a Gateway site key, a person still gets the site and is never sent to the Gateway", async () => {
  const calls = stub();
  const { text } = await run(person(), { LIGHTSAGE_API_KEY: "key", LIGHTSAGE_SITE_KEY: "lsk_test", ORIGIN_URL: "https://acme.framer.website" });
  assert.equal(text, "site page");
  assert.equal(toGateway(calls).length, 0);
  assert.equal(tracked(calls).length, 1);
});

test("Gateway only (no API key): visits by agents and people are recorded once, with the site key", async () => {
  for (const [visit, forwarded] of [[agent(), ["1"]], [person(), []]] as [Request, string[]][]) {
    const calls = stub();
    await run(visit, { LIGHTSAGE_SITE_KEY: "lsk_test", ORIGIN_URL: "https://acme.framer.website" });
    assert.equal(tracked(calls).length, 1);
    assert.equal(tracked(calls)[0].headers.get("x-api-key"), "lsk_test");
    assert.equal(JSON.parse(tracked(calls)[0].body!).tracking_source, "gateway");
    assert.deepEqual(toGateway(calls).map((c) => c.headers.get("x-lightsage-tracked")), forwarded);
  }
});

test("Gateway only: a visit is recorded while the Gateway is down", async () => {
  const calls = stub(() => new Response("down", { status: 503 }));
  const { text } = await run(agent(), { LIGHTSAGE_SITE_KEY: "lsk_down", ORIGIN_URL: "https://acme.framer.website" });
  assert.equal(text, "site page");
  assert.equal(tracked(calls).length, 1);
});

test("when the Gateway passes or fails, the site is served with the request body intact", async () => {
  for (const gateway of [
    () => new Response(null, { status: 204, headers: { "x-lightsage-action": "pass" } }),
    () => new Response("down", { status: 503 }),
  ]) {
    const calls = stub(gateway);
    const { text } = await run(new Request("https://example.com/mcp", { method: "POST", body: '{"jsonrpc":"2.0"}' }), {
      LIGHTSAGE_SITE_KEY: "lsk_test",
      ORIGIN_URL: "https://acme.framer.website",
    });
    assert.equal(text, "site page");
    assert.equal(toSite(calls)[0].url, "https://acme.framer.website/mcp");
    assert.equal(toSite(calls)[0].body, '{"jsonrpc":"2.0"}');
  }
});

test("without ORIGIN_URL on a route, the request goes on to the route's own origin, marked so it is not handled twice", async () => {
  const calls = stub();
  const { text } = await run(person(), { LIGHTSAGE_API_KEY: "key" });
  assert.equal(text, "site page");
  assert.equal(toSite(calls)[0].url, "https://example.com/pricing");
  assert.equal(toSite(calls)[0].headers.get("x-lightsage-forwarder"), "passed");

  // That marked request, if the route sends it back here: straight on, not tracked or forwarded again.
  const again = stub();
  const marked = new Request("https://example.com/pricing", { headers: { "user-agent": "Claude-User/1.0", "x-lightsage-forwarder": "passed" } });
  await run(marked, { LIGHTSAGE_API_KEY: "key", LIGHTSAGE_SITE_KEY: "lsk_test" });
  assert.equal(tracked(again).length, 0);
  assert.equal(toGateway(again).length, 0);
  assert.equal(toSite(again).length, 1);
});

test("on a workers.dev address without ORIGIN_URL it explains what to set instead of looping", async () => {
  const calls = stub();
  const { res, text } = await run(person("https://agent-tracker.acme.workers.dev/"), { LIGHTSAGE_API_KEY: "key" });
  assert.equal(res.status, 500);
  assert.match(text, /ORIGIN_URL/);
  assert.equal(toSite(calls).length, 0);
});

test("RESOLVE_OVERRIDE keeps the visitor's URL", async () => {
  const calls = stub();
  await run(person(), { ORIGIN_URL: "https://backend.example.net", RESOLVE_OVERRIDE: "true" });
  assert.equal(toSite(calls)[0].url, "https://example.com/pricing");
});

/** A site that redirects some paths. Follows a redirect unless told not to, as fetch does. */
function redirectingSite(redirects: Record<string, [number, string]>) {
  const urls: string[] = [];
  const site = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    urls.push(req.url);
    const hit = redirects[req.url];
    if (!hit) return new Response("site page");
    if (req.redirect === "manual") return new Response(null, { status: hit[0], headers: { location: hit[1] } });
    return site(new URL(hit[1], req.url).toString());
  };
  globalThis.fetch = site as typeof fetch;
  return urls;
}

test("the site's redirects reach the visitor instead of being followed", async () => {
  redirectingSite({
    "https://acme.framer.website/old": [301, "/new"],
    "https://acme.framer.website/away": [302, "https://other.example/page"],
  });
  const env = { ORIGIN_URL: "https://acme.framer.website" };
  const moved = (await run(person("https://example.com/old"), env)).res;
  assert.equal(moved.status, 301);
  assert.equal(moved.headers.get("location"), "/new");
  const away = (await run(person("https://example.com/away"), env)).res;
  assert.equal(away.status, 302);
  assert.equal(away.headers.get("location"), "https://other.example/page");
});

test("a redirect to ORIGIN_URL's own host keeps the visitor on the site's domain", async () => {
  redirectingSite({ "https://acme.framer.website/old": [308, "https://acme.framer.website/new?a=1#b"] });
  const { res } = await run(person("https://example.com/old"), { ORIGIN_URL: "https://acme.framer.website" });
  assert.equal(res.status, 308);
  assert.equal(res.headers.get("location"), "https://example.com/new?a=1#b");
});

test("a redirect back to the page the visitor asked for is followed, so it can't loop", async () => {
  const urls = redirectingSite({ "http://acme.framer.website/page": [301, "https://acme.framer.website/page"] });
  const { res, text } = await run(person("https://example.com/page"), { ORIGIN_URL: "http://acme.framer.website" });
  assert.equal(res.status, 200);
  assert.equal(text, "site page");
  assert.equal(urls.at(-1), "https://acme.framer.website/page");
});

test("RESOLVE_OVERRIDE passes the site's redirects on too", async () => {
  redirectingSite({ "https://example.com/old": [301, "https://example.com/new"] });
  const { res } = await run(person("https://example.com/old"), { ORIGIN_URL: "https://backend.example.net", RESOLVE_OVERRIDE: "true" });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("location"), "https://example.com/new");
});

test("a person gets the Gateway's page under a path set in Lightsage", async () => {
  const calls = stub(() => new Response("<html>hosted</html>", { headers: { "content-type": "text/html" } }), ["/resources/"]);
  const person = { "user-agent": "Mozilla/5.0 Chrome/131", "sec-fetch-mode": "navigate" };
  const env = { LIGHTSAGE_SITE_KEY: "lsk_hosted" } as Env;
  assert.equal((await run(new Request("https://example.com/resources/guide", { headers: person }), env)).text, "<html>hosted</html>");
  assert.equal((await run(new Request("https://example.com/pricing", { headers: person }), env)).text, "site page");
  assert.equal(toGateway(calls).length, 1);
});

// Each test uses its own site key: the Worker caches a site's sign-up pages by key.
const signUps = (calls: Call[]) => calls.filter((c) => c.url.includes("/agent-tracking/conversion"));
const SID = "5b1ab0845a6d";
const ORIGIN_URL = "https://acme.framer.website";
const VISIT = `lightsage_sid=${SID}.${"a1".repeat(16)}`;
const visitor = (url: string, cookie?: string) =>
  new Request(url, { headers: { ...Object.fromEntries(person().headers), ...(cookie ? { cookie } : {}) } });

test("a person from an agent's link keeps the visit id across the site's subdomains", async () => {
  stub();
  const { res, text } = await run(visitor(`https://www.example.com/pricing?sid=${SID}`), { LIGHTSAGE_SITE_KEY: "lsk_a", ORIGIN_URL });
  assert.equal(text, "site page");
  assert.match(res.headers.get("set-cookie")!, new RegExp(`^lightsage_sid=${SID}\\.[0-9a-f]{32}; .*Domain=example\\.com; Secure$`));
});

test("a person who came any other way gets no cookie and counts nothing", async () => {
  const calls = stub(undefined, [], ["/welcome"]);
  const { res } = await run(visitor("https://example.com/welcome"), { LIGHTSAGE_SITE_KEY: "lsk_b", ORIGIN_URL });
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal(signUps(calls).length, 0);
});

test("the sign-up page counts one sign-up for the agent's visit, and a reload sends the same one", async () => {
  const calls = stub(undefined, [], ["/welcome"]);
  const env = { LIGHTSAGE_SITE_KEY: "lsk_c", ORIGIN_URL };
  await run(visitor("https://example.com/pricing", VISIT), env);
  assert.equal(signUps(calls).length, 0);
  await run(visitor("https://example.com/welcome/?plan=pro", `a=1; ${VISIT}`), env);
  await run(visitor("https://example.com/welcome", VISIT), env);
  assert.equal(signUps(calls)[0].headers.get("x-api-key"), "lsk_c");
  const sent = signUps(calls).map((c) => JSON.parse(c.body!));
  assert.equal(sent[0].gateway_session, SID);
  assert.equal(sent[0].event_stage, "completed");
  assert.equal(sent[0].path, "/welcome/");
  // Lightsage counts an event id once.
  assert.equal(new Set(sent.map((e) => e.event_id)).size, 1);
  assert.ok(sent[0].event_id.length <= 128);
});

test("two people given the same link are two sign-ups; one opening it twice is one", async () => {
  stub();
  const env = { LIGHTSAGE_SITE_KEY: "lsk_h", ORIGIN_URL };
  const open = async (cookie?: string) =>
    (await run(visitor(`https://example.com/?sid=${SID}`, cookie), env)).res.headers.get("set-cookie")!.split(";")[0];
  const first = await open();
  assert.notEqual(first, await open());
  assert.equal(first, await open(first));
});

test("a sign-up is sent again when Lightsage is briefly down, but not when it is refused", async () => {
  for (const [status, tries] of [[503, 2], [401, 1]] as const) {
    const calls = stub();
    const answer = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await answer(input, init);
      return String(input).includes("/conversion") && signUps(calls).length === 1 ? new Response(null, { status }) : res;
    }) as typeof fetch;
    const post = new Request("https://example.com/__lightsage/sign-up", { method: "POST", headers: { cookie: VISIT } });
    assert.equal((await run(post, { LIGHTSAGE_SITE_KEY: "lsk_i", ORIGIN_URL })).res.status, 204);
    assert.equal(signUps(calls).length, tries);
  }
});

test("the site's own code can count a sign-up, but another site can't", async () => {
  const calls = stub();
  const env = { LIGHTSAGE_SITE_KEY: "lsk_d", ORIGIN_URL };
  const post = (origin: string) =>
    new Request("https://example.com/__lightsage/sign-up", { method: "POST", headers: { origin, cookie: VISIT } });
  assert.equal((await run(post("https://evil.test"), env)).res.status, 403);
  assert.equal(signUps(calls).length, 0);
  assert.equal((await run(post("https://example.com"), env)).res.status, 204);
  assert.equal(signUps(calls).length, 1);
  assert.equal(toSite(calls).filter((c) => !c.url.includes("/conversion")).length, 0);
});

test("LIGHTSAGE_TRACK_VISITS=false leaves people's visits out and agents' to the Gateway", async () => {
  const env = { LIGHTSAGE_SITE_KEY: "lsk_e", LIGHTSAGE_TRACK_VISITS: "false", ORIGIN_URL };
  const calls = stub();
  await run(person(), env);
  await run(agent(), env);
  assert.equal(tracked(calls).length, 0);
  assert.equal(toGateway(calls)[0].headers.get("x-lightsage-tracked"), null);
});

test("opening an agent's link to the sign-up page is not a sign-up", async () => {
  const calls = stub(undefined, [], ["/welcome"]);
  const { res } = await run(visitor(`https://example.com/welcome?sid=${SID}`), { LIGHTSAGE_SITE_KEY: "lsk_f", ORIGIN_URL });
  assert.match(res.headers.get("set-cookie")!, /^lightsage_sid=/);
  assert.equal(signUps(calls).length, 0);
});

test("the install check gets the Worker's version, which matches package.json", async () => {
  stub(() => Response.json({ ok: true }));
  const env = { LIGHTSAGE_SITE_KEY: "lsk_g", ORIGIN_URL };
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal((await run(visitor("https://example.com/__gateway/health"), env)).res.headers.get("x-lightsage-worker"), version);
  assert.equal((await run(agent(), env)).res.headers.get("x-lightsage-worker"), null);
});

test("if the site can't be fetched on a route, the error reaches Cloudflare, which was told to skip the Worker", async () => {
  for (const [env, skipped] of [[{}, true], [{ ORIGIN_URL: "https://acme.framer.website" }, false]] as [Env, boolean][]) {
    globalThis.fetch = (async () => {
      throw new Error("boom");
    }) as typeof fetch;
    let passes = false;
    const ctx = { waitUntil() {}, passThroughOnException: () => (passes = true), props: {} };
    const answer = worker.fetch(person(), env, ctx as unknown as ExecutionContext);
    if (skipped) await assert.rejects(answer, /boom/);
    else assert.equal((await answer).status, 502);
    assert.ok(passes);
  }
});
