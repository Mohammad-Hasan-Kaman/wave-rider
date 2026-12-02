// wr-kv — tiny KV-over-REST service backing the Wave Rider leaderboard.
// Node standard library only. One JSON file per key, written atomically
// (temp file + rename), so a reader never sees a half-written value.
// Listens on 127.0.0.1 only; nginx (mhkaman.com /wr-kv/) is the only
// public face. Every /kv/* request needs Authorization: Bearer <token>.
//
// Contract (see docs/DATABASE.md in the game repo):
//   GET    /kv/:key  -> 200 { value } | 404 { error: 'not-found' }
//   PUT    /kv/:key  { value } -> 200 { ok: true }
//   DELETE /kv/:key  -> 200 { ok: true } | 404 { error: 'not-found' }
//   POST   /submit { nonce, stage, entry } -> 200 { ok: true, rank }
//          | 409 { ok: false, error: 'replay-detected' }
//          | 503 { ok: false, error: 'store-full' }
//          | 400 { ok: false, error: 'bad-nonce' | 'bad-stage' | 'bad-entry' }
//          Atomically (one request): consumes the nonce, appends the entry
//          to scores:stage:<n> and refreshes the precomputed scores:total.
//          The Arvan worker calls this once per accepted submission instead
//          of four sequential KV round-trips — at ~2.7 s per fetch from the
//          edge, four trips blew the isolate's ~3 s per-request budget and
//          every live score submission 500'd.
//   GET    /health   -> 200 { ok: true, keys: n } (no auth; reveals nothing
//                      but a key count, so monitoring can poll it)
//
// Environment:
//   WR_KV_TOKEN  required — the shared secret (also the Arvan STORE_TOKEN)
//   WR_KV_PORT   default 8899
//   WR_KV_DATA   default <this directory>/data
import { createServer } from 'node:http';
import { readFile, writeFile, rename, mkdir, readdir, unlink } from 'node:fs/promises';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.WR_KV_PORT || 8899);
const DATA = process.env.WR_KV_DATA || join(dirname(fileURLToPath(import.meta.url)), 'data');
const TOKEN = process.env.WR_KV_TOKEN || '';
if (!TOKEN) {
  console.error('wr-kv: WR_KV_TOKEN is required');
  process.exit(1);
}
const MAX_BODY = 1024 * 1024; // the worker's biggest value is the nonce list (~200 KB at the cap)

// Keys the worker uses: 'stage:1'..'stage:12' and 'nonces'. Nothing else
// may be stored through this API.
const KEY_RE = /^[A-Za-z0-9:._-]{1,128}$/;

function authed(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return false;
  const got = Buffer.from(h.slice(7));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('body-too-large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// --- /submit helpers -------------------------------------------------------
// Key files hold { value } (the same shape the /kv/ endpoints read and
// write), so the submit path and the plain KV path see identical data.
const keyFile = (key) => join(DATA, encodeURIComponent(key) + '.json');

async function loadValue(key) {
  const raw = await readFile(keyFile(key), 'utf8').catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
  if (raw === null) return null;
  const parsed = JSON.parse(raw);
  return parsed && 'value' in parsed ? parsed.value : parsed;
}

async function saveValue(key, value) {
  const file = keyFile(key);
  const tmp = file + '.tmp-' + process.pid + '-' + randomBytes(6).toString('hex');
  await writeFile(tmp, JSON.stringify({ value }));
  await rename(tmp, file);
}

function bestOf(list, playerId) {
  let best = null;
  for (const e of list) {
    if (!e || e.playerId !== playerId) continue;
    if (!best || e.score > best.score) best = e;
  }
  return best;
}

function bestPerPlayer(list) {
  const best = new Map();
  for (const e of list) {
    if (!e || typeof e.playerId !== 'string') continue;
    if (!best.has(e.playerId) || e.score > best.get(e.playerId).score) best.set(e.playerId, e);
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.createdAt - b.createdAt);
}

// One submission, fully server-side: nonce check, stage append, total
// refresh (same delta semantics as the worker's refreshTotalBoard — only
// the submitted stage can change, so the total moves by this player's
// new best on it minus their previous best), nonce consume. The nonce
// is written last, like the worker used to do it: if anything fails
// before that, a retry can still succeed instead of 409ing on a score
// that never landed.
async function doSubmit(body) {
  const { nonce, stage, entry } = body || {};
  if (typeof nonce !== 'string' || nonce.length < 6 || nonce.length > 80) {
    return { status: 400, body: { ok: false, error: 'bad-nonce' } };
  }
  if (!Number.isInteger(stage) || stage < 1 || stage > 12) {
    return { status: 400, body: { ok: false, error: 'bad-stage' } };
  }
  if (!entry || typeof entry !== 'object' ||
      typeof entry.playerId !== 'string' || entry.playerId.length < 4 || entry.playerId.length > 64 ||
      typeof entry.name !== 'string' ||
      typeof entry.score !== 'number' || !Number.isFinite(entry.score) || entry.score < 0 ||
      !Number.isInteger(entry.createdAt) || entry.stage !== stage) {
    return { status: 400, body: { ok: false, error: 'bad-entry' } };
  }
  const nonces = (await loadValue('nonces')) || [];
  if (!Array.isArray(nonces)) return { status: 500, body: { ok: false, error: 'internal' } };
  if (nonces.includes(nonce)) return { status: 409, body: { ok: false, error: 'replay-detected' } };
  if (nonces.length > 5000) return { status: 503, body: { ok: false, error: 'store-full' } };

  const stageKey = 'scores:stage:' + stage;
  const listBefore = (await loadValue(stageKey)) || [];
  if (!Array.isArray(listBefore)) return { status: 500, body: { ok: false, error: 'internal' } };
  const bestBefore = bestOf(listBefore, entry.playerId);
  const list = [...listBefore, entry];
  await saveValue(stageKey, list);
  const bestAfter = bestOf(list, entry.playerId);
  const newBest = bestAfter ? bestAfter.score : 0;
  const oldBest = bestBefore ? bestBefore.score : 0;
  if (!(newBest - oldBest === 0 && bestBefore)) {
    const totals = (await loadValue('scores:total')) || [];
    if (!Array.isArray(totals)) return { status: 500, body: { ok: false, error: 'internal' } };
    let tot = totals.find((t) => t.playerId === entry.playerId);
    if (!tot) {
      tot = { playerId: entry.playerId, name: entry.name, score: 0, stages: 0, createdAt: entry.createdAt };
      totals.push(tot);
    }
    tot.score += newBest - oldBest;
    if (!bestBefore) tot.stages += 1;
    if (entry.createdAt >= tot.createdAt) { tot.name = entry.name; tot.createdAt = entry.createdAt; }
    totals.sort((a, b) => b.score - a.score || a.createdAt - b.createdAt);
    await saveValue('scores:total', totals);
  }
  nonces.push(nonce);
  await saveValue('nonces', nonces);
  const rank = bestPerPlayer(list).findIndex((e) => e.playerId === entry.playerId) + 1;
  return { status: 200, body: { ok: true, rank } };
}

// Submits read and write three keys; overlapping ones must not interleave
// their reads, or one entry is lost. Node runs one request at a time
// between awaits, so a promise chain serializes them.
let submitQueue = Promise.resolve();

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      const files = await readdir(DATA).catch(() => []);
      return send(res, 200, { ok: true, keys: files.filter((f) => f.endsWith('.json')).length });
    }
    if (req.method === 'POST' && url.pathname === '/submit') {
      if (!authed(req)) return send(res, 401, { error: 'unauthorized' });
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, { error: 'bad-body' });
      }
      // The body is read; only the three-key update is queued, so a slow
      // disk never holds the request stream open.
      submitQueue = submitQueue.then(() => doSubmit(body)).then((out) => {
        if (!res.writableEnded) send(res, out.status, out.body);
      }).catch((e) => {
        console.error('wr-kv submit error:', e.message);
        if (!res.writableEnded) send(res, 500, { error: 'internal' });
      });
      return;
    }
    const m = url.pathname.match(/^\/kv\/(.+)$/);
    if (!m) return send(res, 404, { error: 'not-found' });
    if (!authed(req)) return send(res, 401, { error: 'unauthorized' });
    const key = decodeURIComponent(m[1]);
    if (!KEY_RE.test(key)) return send(res, 400, { error: 'bad-key' });
    const file = join(DATA, encodeURIComponent(key) + '.json');

    if (req.method === 'GET') {
      const raw = await readFile(file, 'utf8').catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
      if (raw === null) return send(res, 404, { error: 'not-found' });
      return send(res, 200, JSON.parse(raw));
    }
    if (req.method === 'PUT') {
      const parsed = JSON.parse(await readBody(req));
      if (!parsed || typeof parsed !== 'object' || !('value' in parsed)) {
        return send(res, 400, { error: 'bad-body' });
      }
      const tmp = file + '.tmp-' + process.pid + '-' + randomBytes(6).toString('hex');
      await writeFile(tmp, JSON.stringify(parsed));
      await rename(tmp, file);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'DELETE') {
      try {
        await unlink(file);
      } catch (e) {
        if (e.code === 'ENOENT') return send(res, 404, { error: 'not-found' });
        throw e;
      }
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'method-not-allowed' });
  } catch (e) {
    console.error('wr-kv error:', e.message);
    if (!res.writableEnded) send(res, e.message === 'body-too-large' ? 413 : 500, { error: 'internal' });
  }
});

await mkdir(DATA, { recursive: true });
server.listen(PORT, '127.0.0.1', () => {
  console.log(`wr-kv listening on 127.0.0.1:${PORT} (data: ${DATA})`);
});
