# ONE HOP — storage design

## Why an adapter?

The documented ArvanCloud Edge runtime (fetch-event workers, `env` variables)
does not include a built-in database or KV store. Persistence therefore goes
through a small storage adapter with two implementations:

| Adapter | When | Durability |
|---|---|---|
| `memory` | No `STORE_URL` set. Local development and tests only. | Lost on restart. Never use in production. |
| `rest` | `STORE_URL` + `STORE_TOKEN` set. | Whatever the backing store guarantees. |

The active adapter is always visible at `GET /api/health` (`store` field) —
a development deployment can never silently look like a production one.

## REST adapter contract

The `rest` adapter expects a minimal KV-over-REST endpoint (implementable
with ArvanCloud Object Storage pre-signed objects, a small managed-database
REST gateway, or any equivalent service you control):

```
GET  {STORE_URL}/kv/{url-encoded-key}
     Authorization: Bearer {STORE_TOKEN}
     -> 200 { "value": <any JSON> }        (404 when the key does not exist)
PUT  {STORE_URL}/kv/{url-encoded-key}
     Authorization: Bearer {STORE_TOKEN}
     Body: { "value": <any JSON> }
     -> 200
POST {STORE_URL}/submit
     Authorization: Bearer {STORE_TOKEN}
     Body: { "nonce": "<6..80 chars>", "stage": 1..12, "entry": <score record> }
     -> 200 { "ok": true, "rank": <stage rank of this player> }
     -> 409 { "ok": false, "error": "replay-detected" }   (nonce already used)
     -> 503 { "ok": false, "error": "store-full" }        (nonce list full)
     -> 400 { "ok": false, "error": "bad-nonce" | "bad-stage" | "bad-entry" }
     One request does the whole persistence step server-side: consume the
     nonce, append the entry to scores:stage:<n>, refresh the precomputed
     scores:total. A submission must cost exactly one store round-trip —
     one fetch from the edge costs ~2.7 s live and the isolate's
     per-request budget is ~3 s, so the old four-fetch submit path 500'd
     every live submission.
```

## Production backing store: wr-kv on the VPS

The live game stores its leaderboards in **wr-kv**, a tiny Node
standard-library-only service (`server/wr-kv/`, one JSON file per key,
atomic temp-file + rename writes) running on the nikravan VPS as the
systemd service `wr-kv` (user `www-data`, port `127.0.0.1:8899`, data in
`/var/lib/wr-kv`). It is reachable only through nginx on mhkaman.com:

```
https://mhkaman.com/wr-kv/  ->  proxy to 127.0.0.1:8899/
```

(`location /wr-kv/` in the mhkaman.com 443 vhost; the prefix is stripped,
so `/wr-kv/kv/stage:1` arrives upstream as `/kv/stage:1`. The site itself
is untouched — the location only adds this one path.)

Arvan Edge app environment for the game:

| Variable | Value |
|---|---|
| `STORE_URL` | `https://mhkaman.com/wr-kv` |
| `STORE_TOKEN` | the token in `/etc/wr-kv/env` on the VPS (`WR_KV_TOKEN`, generated with `openssl rand -hex 32`) — never committed anywhere; read it from the VPS when configuring Arvan |

Service notes:

- `GET /health` (no auth) reports `{ ok: true, keys: n }`; every `/kv/*`
  request needs the Bearer token (wrong or missing token → `401`).
- Keys are restricted to `[A-Za-z0-9:._-]{1,128}`; bodies are capped at
  1 MB (the biggest value, the nonce list, stays far below that).
- The service binds `127.0.0.1` only and runs as `www-data` under
  `ProtectSystem=strict`; restarting it never loses data (files on disk).
- If the token ever leaks, regenerate it in `/etc/wr-kv/env`, restart the
  service, and update the Arvan `STORE_TOKEN` to match — the old token
  stops working immediately.
- Backup: the data directory is `/var/lib/wr-kv` (one `.json` file per
  key); copying that directory is a full backup of every leaderboard.

Keys used by the game:

| Key | Value |
|---|---|
| `scores:stage:<1..12>` | Array of score records for one stage |
| `scores:total` | Precomputed global board: one entry per player (`playerId`, `name`, `score` = sum of per-stage bests, `stages` = stages with a score, `createdAt`), best-first |
| `scores:daily:YYYY-MM-DD` | Legacy daily-challenge records (dormant) |
| `nonces` | Array of consumed submission nonces (anti-replay) |
| `briefing:YYYY-MM-DD` | Cached mission briefing string |

## Score record schema

```json
{
  "id": "s-<nonceHash>-<timestamp36>",
  "playerId": "p-xxxxxxxx",          // anonymous local id; no personal data
  "name": "Display name",            // sanitised, max 24 chars
  "scope": "stage",                   // the submitted mode
  "stage": 3,                          // the stage this run belongs to
  "score": 705,                       // server-recomputed, never client-claimed
  "won": true,                        // stage goal met, from the replay
  "stars": 2,                         // 0-3, from the replay
  "kills": 16,
  "gems": 16,
  "level": 2,                         // highest garden level reached
  "distance": 7624,                   // world units flown, from the replay
  "durationTicks": 2130,              // simulated run length (60 ticks = 1s)
  "inputsHash": 123456789,            // hash of the submitted input log
  "createdAt": 1760000000000
}
```

## Leaderboard semantics

- Per-stage boards rank each player's **best** record on that stage.
- The global ("total") board sums each player's best record across all
  12 stages; it is precomputed in `scores:total` on every accepted
  submission (only the submitted stage can change, so the stored entry is
  updated by that stage's delta). A total read costs one store fetch.
  If the key is missing (empty store, or data written before the
  precomputed board existed), the worker falls back to aggregating the
  twelve per-stage lists — twelve parallel store fetches, which trip the
  isolate's per-request budget on a populated live store, so a legacy
  store needs one accepted submission (or a one-time manual seeding of
  the key) before the total board is fast.
- Ordering: score descending; ties broken by earlier `createdAt`.
- Top 50 are returned; a player's own rank is computed over the full list.
- Records are append-only; invalid runs never reach storage because
  validation (checkpoint-segment verification, or a full deterministic
  replay for short runs) happens before any write.

## Operational notes

- The `nonces` array is capped by the worker (submissions are refused with
  `store-full` beyond 5000 entries) — rotate or shard it if the game ever
  outgrows that; the cap exists so a misconfigured store fails loudly instead
  of growing without bound.
- Daily score keys are naturally partitioned by date, so old challenges can
  be archived or deleted per key without touching the global board.
