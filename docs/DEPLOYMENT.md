# ONE HOP — deployment on ArvanCloud

Deployment is a manual, one-time setup in your own ArvanCloud account. No
step here can be automated from this repository, and nothing in the game
pretends otherwise: until the API is reachable, the game runs in clearly
labelled local mode.

## What gets deployed where

| Part | Where | How |
|---|---|---|
| Game + API, one file (`edge/worker.deploy.js`) | ArvanCloud Edge Computing app | Paste the built file in the panel — the app serves the page, CSS, JS and `/api/*` itself, no separate static hosting or CDN origin |
| API only (`edge/worker.js`) | Same, alternative | Only if the statics live elsewhere (see Step 4) |
| Leaderboard data | wr-kv on the VPS (see DATABASE.md) | Configure `STORE_URL` / `STORE_TOKEN` |

## Step 1 — Build the deploy bundle

```sh
npm run build:deploy
```

This regenerates `edge/worker.deploy.js` (single self-contained file: the
API worker with the shared core inlined, plus every file in `public/`
embedded) from `edge/worker.src.js` + `public/js/core.js` + `public/`.
Commit both the sources and the built file; deploy the built file.
(`npm run build:worker` builds the API-only `edge/worker.js` instead —
used by the local dev server and the tests.)

## Step 2 — Create the Edge app

1. In the ArvanCloud panel, open **Edge Computing** and create a new app.
2. Paste the full contents of `edge/worker.deploy.js` as the app code (or upload it
   via ArvanCLI if you prefer).
3. Note the app's default subdomain under `arvanedge.ir` (assigned by Arvan)
   and its reserved `env.EC_URL` value.

## Step 3 — Set environment variables

In the app's environment settings (values are JSON; read in code as
`env.<name>`):

| Variable | Required | Value |
|---|---|---|
| `STORE_URL` | For a persistent leaderboard | `https://mhkaman.com/wr-kv` (the wr-kv service; see DATABASE.md) |
| `STORE_TOKEN` | With `STORE_URL` | The token in `/etc/wr-kv/env` on the VPS. Mark it encrypted in the panel. |
| `AI_API_URL` | Optional | OpenAI-compatible chat endpoint for the AI Mission Director |
| `AI_API_KEY` | Optional | API key for that endpoint. Mark it encrypted. Never put this in frontend code. |
| `AI_MODEL` | Optional | Model name; defaults to `default` |

If `STORE_URL` is left empty, the worker uses the in-memory adapter and
`GET /api/health` reports `"store": "memory"` — acceptable for a test
deployment, not for the contest entry, because scores vanish on restart.

## Step 4 — Bind routes

The deploy bundle serves everything from the one Edge app, so there is
nothing else to bind: the game's API calls are same-origin by default and
the page, CSS, JS, favicon and `/api/*` all come from the app.

Only if the statics live elsewhere (the API-only `edge/worker.js` setup):

1. Bind your CDN domain to the Edge app for the path prefix `/api/*` so the
   game's API calls are same-origin (the client defaults to same-origin).
2. Serve the contents of `public/` for everything else (static hosting / CDN
   origin of your choice).
3. Alternative: host the game on a different domain and set
   `window.ONEHOP_API_BASE = 'https://<your-edge-app-domain>'` in a small
   inline script before `js/ui.js` loads. The worker already sends permissive
   CORS headers for this case.

## Step 5 — Verify the deployment

```sh
curl https://<your-domain>/api/health
# expect: {"ok":true,"rulesVersion":"7.0.0","store":"rest","ai":false,...}

curl "https://<your-domain>/api/leaderboard?scope=total"
# expect: {"ok":true,"scope":"total","entries":[...],"mine":null}
```

Then open the game, finish one run, and confirm on the result card that the
score was saved to the leaderboard, and that your entry appears there.

## Step 6 — Keep it alive for judging

Per the contest rules, the game must stay reachable at the same address until
results are announced. Do not rotate the domain, the store, or the app after
submitting; if you must redeploy the worker, re-run Step 5 afterwards.

## Local development (no Arvan account needed)

```sh
npm start          # http://localhost:8787 — static game + real worker under /api/*
npm test           # full automated test suite
STORE_URL=... STORE_TOKEN=... npm start   # test against a real store locally
```
