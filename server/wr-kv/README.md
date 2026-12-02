# wr-kv — Wave Rider leaderboard store

A tiny KV-over-REST service (Node standard library only) that backs the
game's leaderboards. One JSON file per key, written atomically (temp file
+ rename), so a reader never sees a half-written value. Listens on
`127.0.0.1` only; nginx on mhkaman.com (`location /wr-kv/`) is the only
public face.

## Contract

```
GET    /kv/:key  -> 200 { value } | 404 { error: 'not-found' }
PUT    /kv/:key  { value } -> 200 { ok: true }
DELETE /kv/:key  -> 200 { ok: true } | 404 { error: 'not-found' }
POST   /submit { nonce, stage, entry } -> 200 { ok: true, rank }
       | 409 { ok: false, error: 'replay-detected' }
       | 503 { ok: false, error: 'store-full' }
       | 400 { ok: false, error: 'bad-nonce' | 'bad-stage' | 'bad-entry' }
       One request, server-side: consume the nonce, append the entry to
       scores:stage:<n>, refresh the precomputed scores:total. The game
       worker submits through this endpoint only — one fetch from the
       edge costs ~2.7 s live and the isolate's per-request budget is
       ~3 s, so sequential KV round-trips 500 every submission.
GET    /health   -> 200 { ok: true, keys: n }   (no auth)
```

Every `/kv/*` request needs `Authorization: Bearer <WR_KV_TOKEN>`
(wrong or missing → `401`). Keys are restricted to
`[A-Za-z0-9:._-]{1,128}`; bodies are capped at 1 MB.

## Environment

| Variable | Default | Notes |
|---|---|---|
| `WR_KV_TOKEN` | — (required) | Shared secret; also the Arvan `STORE_TOKEN` |
| `WR_KV_PORT` | `8899` | |
| `WR_KV_DATA` | `<this directory>/data` | One `.json` file per key |

## Deploy (VPS)

```sh
# on the VPS, as root:
mkdir -p /opt/wr-kv /var/lib/wr-kv /etc/wr-kv
chown www-data:www-data /var/lib/wr-kv
chmod 700 /etc/wr-kv
cp server/wr-kv/index.mjs /opt/wr-kv/index.mjs
cp server/wr-kv/wr-kv.service /etc/systemd/system/wr-kv.service
chmod 644 /opt/wr-kv/index.mjs /etc/systemd/system/wr-kv.service
printf "WR_KV_PORT=8899\nWR_KV_DATA=/var/lib/wr-kv\nWR_KV_TOKEN=%s\n" \
  "$(openssl rand -hex 32)" > /etc/wr-kv/env
chmod 600 /etc/wr-kv/env
systemctl daemon-reload
systemctl enable --now wr-kv
curl -s http://127.0.0.1:8899/health   # {"ok":true,"keys":0}
```

Then add the nginx location to the mhkaman.com 443 vhost (back the file up
first) and reload:

```nginx
location /wr-kv/ {
    proxy_pass http://127.0.0.1:8899/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 10s;
    client_max_body_size 1m;
}
```

Read the token back from `/etc/wr-kv/env` when configuring the Arvan app
(`STORE_URL=https://mhkaman.com/wr-kv`, `STORE_TOKEN=<token>`). If the
token ever leaks, regenerate it there, restart the service, and update
Arvan to match.

## Local test

```sh
WR_KV_TOKEN=test-token WR_KV_PORT=18999 WR_KV_DATA=/tmp/wr-kv-test node index.mjs
curl -s -H 'Authorization: Bearer test-token' http://127.0.0.1:18999/health
```

The automated suite (`npm test` in the repo root) spins this service up on
localhost and asserts a score survives a worker restart through it.
