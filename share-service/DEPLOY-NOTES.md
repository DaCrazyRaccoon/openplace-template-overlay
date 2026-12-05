# Share service — deploy notes (Phase 3, Batch 9)

The Worker `snowy-base-78d1` stores template share codes in the R2 bucket
`openplacetemplateoverlay`. The source was not in git before; commit
`750678d` adds it unchanged (the deployed state). The next commit hardens it.
Nothing is deployed yet: the owner deploys.

## What changed

| Audit | Change |
|---|---|
| SS-1 | A code is reused only when the stored payload is the same: new objects keep a SHA-256 of the payload (`customMetadata.sha256`); objects stored before this change are compared by size and text. On a mismatch the service makes a new code and points the index to it. Existing codes keep working. |
| SS-2 | `POST /v1/share` answers 411 without `Content-Length` and 413 above the cap before it reads the body. A proof in an `X-Share-Proof` header is checked before the body; the proof in the body still works. |
| SS-3 | Per-IP limits through the Workers Rate Limiting binding (`ratelimits` in `wrangler.jsonc`): 10 writes and 120 reads per minute, answer 429. Without the binding there is no limit (the code checks). |
| SS-4 | The payload is decoded (gunzip capped at 64 MB) and checked: version 1–3, a `data:image/…;base64,` image, optional name (at most 1,000 characters), sizes, opacity, ratio flag, colour indices, position. Bad payloads get 400. |
| SS-5 | The source, config and tests are tracked; `.wrangler/`, `node_modules/` and `.dev.vars` are not. |
| SS-7 | Every error keeps its CORS headers. A Turnstile call that fails or takes more than 5 s gives 503; an R2 error gives 500 with a JSON message. |
| SS-8 | `X-Content-Type-Options: nosniff` on every response; preflights are cached for a day (`Access-Control-Max-Age`). Localhost origins (API and challenge frame) only when `ALLOW_LOCAL_ORIGINS` is `"1"`. |

Not changed (owner decisions, audit SS-6): the personal `workers.dev` host and
account, no retention period, no delete path. The overlay (1.12.1 and later)
can already use another origin: the host page sets
`window.__openplaceShareServiceOrigin` before it loads the script.

## Before you deploy

1. Use wrangler 4.36 or later (the `ratelimits` key needs it).
2. The namespace ids `4201` and `4202` must be unused in the Cloudflare
   account. Change them in `wrangler.jsonc` if another Worker uses them.
3. Run the tests (Node 20 or later, no install): `npm test` in `share-service/`.

## Deploy

```sh
cd share-service
npx wrangler deploy
```

The secret `TURNSTILE_SECRET` stays as it is (secrets survive a deploy).
Check afterwards: `curl -s https://snowy-base-78d1.olivierdb.workers.dev/` answers
`{"service":"openplace template sharing"}`, then share one locked template
from the overlay and import the code.

### Key for the site's server (optional)

The game server can store event templates without a human check. It sends
the header `X-Share-Key`; the Worker compares it with the secret
`ADMIN_SHARE_KEY` (32 characters or more). A request with the right key
skips the origin check, the write limit and Turnstile. A wrong key gets 403.
Without the secret the header is refused and nothing else changes.

```sh
npx wrangler secret put ADMIN_SHARE_KEY
```

The game server gets the same value as `TEMPLATE_SHARE_KEY`. Treat it like a
password: anyone who has it can fill the bucket. To revoke it, put a new
value or run `npx wrangler secret delete ADMIN_SHARE_KEY`.

Rollback: `npx wrangler rollback` (the previous deployment), or deploy
commit `750678d`.

## Notes

- CPU: the payload check and the hash cost CPU time in proportion to the
  share size. On the Workers Free plan (10 ms CPU per request) very large
  shares can fail with error 1102; the JSON parse of such a body already
  costs a lot today. The Paid plan has no practical limit here.
- Local development: put `ALLOW_LOCAL_ORIGINS=1` and `TURNSTILE_SECRET=…` in
  `share-service/.dev.vars` (ignored by git) and run `npx wrangler dev`.
- Later, after this deploy: an overlay release can send the Turnstile proof
  in the `X-Share-Proof` header. Do not ship that before the deploy: the old
  Worker does not allow that header in its CORS preflight.
