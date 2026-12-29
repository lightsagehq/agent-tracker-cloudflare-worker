# Lightsage Cloudflare Worker

One Worker in front of your site for [Lightsage](https://lightsage.com) Agent Analytics and the Lightsage Gateway. Use it when your domain is on Cloudflare, whatever serves the site: Framer, Webflow, a docs host, a static site or your own server. Your site needs no code changes.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lightsagehq/agent-tracker-cloudflare-worker)

## How it works

For each request to your site, the Worker:

1. Records the visit, by a person or an agent, so you see in Lightsage which AI agents read which pages.
2. If you use the Gateway, sends AI agents' requests to it. Agents get answers written for them, an MCP server and paid paths.
3. Serves your site as usual for everything else, and whenever the Gateway passes or doesn't answer.

People's page views always get your site, except under the paths you choose in Lightsage for hosted pages: there they get the page you published, in your site's design. The Worker reads those paths from Lightsage, so there is nothing to set here. If tracking or the Gateway fails, the page is still served, except for paid paths, which stay closed until payments can be checked.

A domain can only send its traffic through one Worker, so this same Worker does both. Use it for Agent Analytics alone, or for the Gateway, which records visits too with only its site key.

**What a recorded visit sends.** The page's address, and the visitor's IP address, country and browser name, with the request headers that help tell agents from people. With the site key, only campaign tags (`utm_*`, `ref`, `source`) are kept from a person's address. With `LIGHTSAGE_API_KEY`, the full address and referrer are sent.

## Setup

### 1. Deploy the Worker

Click **Deploy to Cloudflare** above, or deploy it yourself:

```bash
npm install
npx wrangler deploy
```

### 2. Add your keys

In the Cloudflare dashboard, open **Workers & Pages**, then your Worker, then **Settings → Variables and Secrets**:

| Variable | Type | When | What |
|----------|------|------|------|
| `LIGHTSAGE_API_KEY` | Secret | Agent Analytics alone | Your API key from Agent Analytics setup in Lightsage. Not needed with `LIGHTSAGE_SITE_KEY`. `SAPIENT_API_KEY`, the older name, still works. |
| `LIGHTSAGE_SITE_KEY` | Secret | Gateway | The site key from Gateway setup in Lightsage (`lsk_…`). |
| `LIGHTSAGE_TRACK_VISITS` | Text | Optional | `false` stops recording visits with the site key. Agents the Gateway answers are still recorded there. |
| `LIGHTSAGE_PROTECT` | Text | Optional | Paid paths the Gateway guards, comma-separated, e.g. `/premium/,/reports/`. |
| `LIGHTSAGE_PROTECT_WHEN_DOWN` | Text | Optional | Paid paths answer 503 while the Gateway can't check a payment. `serve` opens them, free, instead. |
| `ORIGIN_URL` | Text | See step 3 | Where your site is served from, e.g. `https://yoursite.framer.website`. |
| `RESOLVE_OVERRIDE` | Text | Optional | `true` keeps your domain's `Host` header and connects to `ORIGIN_URL`'s host. |

### 3. Put the Worker in front of your site

Under **Websites**, open your domain, then **Workers Routes → Add route**: route `yourdomain.com/*`, and this Worker (named `agent-tracker` unless you renamed it). The DNS record for the domain must be **Proxied** (orange cloud).

If Cloudflare asks for the route's failure mode, choose **Fail open**. Cloudflare's free plan allows [100,000 Worker requests a day](https://developers.cloudflare.com/workers/platform/limits/) across your account, and this route counts images and scripts too. Past the limit, **Fail open** sends visitors straight to your site, while **Fail closed** shows them an error. Workers Paid has no daily limit. If your site is only reachable through `ORIGIN_URL`, use Workers Paid: with the Worker skipped, there is nothing behind the route.

Then pick how the Worker reaches your site:

- **The domain already serves your site through Cloudflare:** leave `ORIGIN_URL` unset. The Worker passes requests on to the site behind the route.
- **Your site is hosted elsewhere** (for example a Framer or Webflow address): set `ORIGIN_URL` to that address.
- **The host checks your public domain** (a custom docs domain on a CNAME, for example): set `ORIGIN_URL` to the host's address and `RESOLVE_OVERRIDE=true`. The Worker keeps the visitor's URL and `Host` header but connects to `ORIGIN_URL`'s host.

## Check it works

```bash
curl -A "Claude-User" https://yourdomain.com/
```

- With the Gateway set up, this returns the Gateway's markdown answer.
- The visit shows up in Lightsage shortly after, under Agent Analytics or Gateway → Traffic.
- A normal browser visit shows your site unchanged.

## Count sign-ups from agents

The Worker counts people who came from an AI agent and signed up. Needs `LIGHTSAGE_SITE_KEY`. Tell Lightsage what a sign-up is, either way:

- **A page:** in Gateway setup, enter the page people see only after they sign up, such as `/welcome`.
- **Your own code**, in the browser, once the account is created:

  ```js
  fetch("https://yourdomain.com/__lightsage/sign-up", { method: "POST", credentials: "include", keepalive: true }).catch(() => {});
  ```

To count sign-ups, the Worker can set first-party cookies (`lightsage_sid`, `lightsage_from`, up to 30 days), and it sends the person's IP address and browser name to Lightsage when they sign up.

Use the address the Worker runs on. This also works from an app on a subdomain, such as `app.yourdomain.com`, without adding the Worker there. If the app sends a Content-Security-Policy, add your site to `connect-src`. Sign-ups on a different domain can't be counted.

## Updating

Lightsage tells you in Gateway setup when a newer version is out. If you used **Connect Cloudflare**, click **Update** there.

If you deployed with the button, Cloudflare made a copy of this repository in your GitHub account. To update, pull this repository's changes into your copy, or deploy again with the button and move your route and variables to the new Worker.

## Development

Raise the version in `package.json` and `src/version.ts` with every change to `src/` or the dependencies.

```bash
npm install
npm test          # unit tests
npm run typecheck
npx wrangler dev --host yourdomain.com   # run it in front of your live site
```

## License

MIT
