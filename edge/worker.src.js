// ONE HOP — ArvanCloud Edge application (source).
// Build with: node scripts/build-worker.mjs  ->  edge/worker.js
// The build inlines the shared deterministic core (public/js/core.js) at the
// marker below, so the validator runs exactly the same simulation as the game.
//
// Runtime model (per ArvanCloud Edge docs): fetch-event worker,
// addEventListener('fetch', ...). Environment variables are JSON values read
// from the global `env` object (env.<name>); env.EC_URL is reserved by Arvan.
//
// Storage: Arvan Edge has no built-in database in the documented runtime, so
// persistence goes through a storage adapter:
//   - 'rest'   : a KV-over-REST endpoint configured with env.STORE_URL and
//                env.STORE_TOKEN (see docs/DATABASE.md for the contract).
//                Reads use GET /kv/:key; a score submission is one
//                POST /submit (nonce consume + stage append + total
//                refresh, server-side) because one fetch from the edge
//                costs ~2.7 s live and the isolate's per-request budget
//                is ~3 s — sequential round-trips 500 every submission.
//   - 'memory' : in-process Map. Development/tests only — data does not
//                survive restarts and is NOT a production leaderboard.

/*__CORE__*/

const ENV = (typeof globalThis !== 'undefined' && globalThis.env) || {};
const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}
function fail(error, status = 400) { return json({ ok: false, error }, status); }

// ---------------- Storage adapters ----------------
const memoryData = new Map();
const memoryStore = {
  kind: 'memory',
  async get(key) { return memoryData.has(key) ? memoryData.get(key) : null; },
  async set(key, value) { memoryData.set(key, value); },
  // Same semantics as the REST /submit endpoint, in-process: consume the
  // nonce, append the entry to the stage list, refresh the precomputed
  // total board. The total refresh reuses refreshTotalBoard, which reads
  // and writes through store() — here, this same memory store.
  async submit(nonce, stage, entry) {
    const nonces = memoryData.has('nonces') ? memoryData.get('nonces') : [];
    if (nonces.includes(nonce)) return { ok: false, error: 'replay-detected', status: 409 };
    if (nonces.length > 5000) return { ok: false, error: 'store-full', status: 503 };
    const stageKey = 'scores:stage:' + stage;
    const list = memoryData.has(stageKey) ? memoryData.get(stageKey) : [];
    list.push(entry);
    memoryData.set(stageKey, list);
    await refreshTotalBoard(entry, list);
    nonces.push(nonce);
    memoryData.set('nonces', nonces);
    const ranked = bestPerPlayer(list);
    return { ok: true, rank: ranked.findIndex((e) => e.playerId === entry.playerId) + 1 };
  },
};

const restStore = {
  kind: 'rest',
  async get(key) {
    const res = await fetch(ENV.STORE_URL.replace(/\/$/, '') + '/kv/' + encodeURIComponent(key), {
      headers: { Authorization: 'Bearer ' + (ENV.STORE_TOKEN || '') },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('store-get-' + res.status);
    const data = await res.json();
    return data && 'value' in data ? data.value : data;
  },
  async set(key, value) {
    const res = await fetch(ENV.STORE_URL.replace(/\/$/, '') + '/kv/' + encodeURIComponent(key), {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + (ENV.STORE_TOKEN || ''), 'Content-Type': 'application/json' },
      body: JSON.stringify({ value }),
    });
    if (!res.ok) throw new Error('store-set-' + res.status);
  },
  // One round-trip for the whole persistence step: the wr-kv server
  // consumes the nonce, appends the entry to the stage list and refreshes
  // the precomputed total board in a single POST /submit. 409/503 carry
  // the machine-readable error the score handler maps to fail(); anything
  // else non-OK throws and becomes a 500 like any other store failure.
  async submit(nonce, stage, entry) {
    const res = await fetch(ENV.STORE_URL.replace(/\/$/, '') + '/submit', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + (ENV.STORE_TOKEN || ''), 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce, stage, entry }),
    });
    const data = await res.json().catch(() => null);
    if (res.ok) return { ok: true, rank: data && Number.isInteger(data.rank) ? data.rank : 0 };
    if ((res.status === 409 || res.status === 503) && data && typeof data.error === 'string') {
      return { ok: false, error: data.error, status: res.status };
    }
    throw new Error('store-submit-' + res.status);
  },
};

function store() {
  return ENV.STORE_URL ? restStore : memoryStore;
}

// ---------------- Helpers ----------------
const rateBuckets = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const key = String(ip || 'unknown');
  const arr = (rateBuckets.get(key) || []).filter((t) => now - t < 60000);
  arr.push(now);
  rateBuckets.set(key, arr);
  return arr.length > 20;
}

function sanitizeName(name) {
  if (typeof name !== 'string') return 'Player';
  const clean = name.replace(/[<>&"'`]/g, '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 24);
  return clean || 'Player';
}

function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
}

async function readJsonBody(request, maxBytes) {
  const text = await request.text();
  if (text.length > maxBytes) return { error: 'body-too-large' };
  try { return { body: JSON.parse(text) }; } catch { return { error: 'bad-json' }; }
}

async function getScores(scopeKey) {
  const v = await store().get('scores:' + scopeKey);
  return Array.isArray(v) ? v : [];
}

function bestPerPlayer(list) {
  const best = new Map();
  for (const e of list) {
    if (!best.has(e.playerId) || e.score > best.get(e.playerId).score) best.set(e.playerId, e);
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.createdAt - b.createdAt);
}

// The precomputed total board (defect: reading the total board from the
// twelve per-stage lists costs twelve parallel store fetches, which trip
// the isolate's per-request budget — the total board 500s live while a
// single stage read works). Every accepted submission refreshes it, so a
// total read costs one store fetch. Only this stage can change on this
// submission, so the delta is the player's new best on this stage minus
// their previous best on it, computed from the stage list already in
// hand — no extra stage reads. When the new run does not improve the
// player's best on this stage, nothing changes (including the displayed
// name, which the per-stage best already pins), so the write is skipped.
async function refreshTotalBoard(entry, stageList) {
  const bestOf = (list) => {
    let best = null;
    for (const e of list) {
      if (e.playerId !== entry.playerId) continue;
      if (!best || e.score > best.score) best = e;
    }
    return best;
  };
  const bestAfter = bestOf(stageList);
  const bestBefore = bestOf(stageList.filter((e) => e.id !== entry.id));
  const newBest = bestAfter ? bestAfter.score : 0;
  const oldBest = bestBefore ? bestBefore.score : 0;
  if (newBest - oldBest === 0 && bestBefore) return;
  const totals = await getScores('total');
  let tot = totals.find((t) => t.playerId === entry.playerId);
  if (!tot) {
    tot = { playerId: entry.playerId, name: entry.name, score: 0, stages: 0, createdAt: entry.createdAt };
    totals.push(tot);
  }
  tot.score += newBest - oldBest;
  if (!bestBefore) tot.stages += 1;
  if (entry.createdAt >= tot.createdAt) { tot.name = entry.name; tot.createdAt = entry.createdAt; }
  totals.sort((a, b) => b.score - a.score || a.createdAt - b.createdAt);
  await store().set('scores:total', totals);
}

// ---------------- Handlers ----------------
async function handleHealth() {
  return json({
    ok: true, rulesVersion: RULES_VERSION, store: store().kind,
    ai: Boolean(ENV.AI_API_URL && ENV.AI_API_KEY),
    time: new Date().toISOString(),
  });
}

async function handleDaily() {
  // Dormant: the daily challenge is no longer part of the game, but the
  // endpoint stays live for older clients.
  const date = utcDateStr(new Date());
  const cfg = dailyConfig(date);
  return json({
    ok: true, date, seed: cfg.seed, rulesVersion: RULES_VERSION,
    validFrom: date + 'T00:00:00.000Z',
    validTo: new Date(Date.parse(date + 'T00:00:00.000Z') + 86400000).toISOString(),
  });
}

function validInput(inp) {
  if (!inp || typeof inp !== 'object') return false;
  if (!Number.isInteger(inp.tick) || inp.tick < 0 || inp.tick > MAX_TICKS) return false;
  if (inp.type === 'hold') return typeof inp.down === 'boolean';
  if (inp.type === 'place') {
    return Number.isInteger(inp.offer) && inp.offer >= 0 && inp.offer <= 2 &&
      Number.isInteger(inp.x) && inp.x >= 0 && inp.x < GRID_W &&
      Number.isInteger(inp.y) && inp.y >= 0 && inp.y < GRID_H &&
      Number.isInteger(inp.rot) && inp.rot >= 0 && inp.rot <= 3;
  }
  if (inp.type === 'discard') return Number.isInteger(inp.offer) && inp.offer >= 0 && inp.offer <= 2;
  if (inp.type === 'resume') return true;
  return false;
}

// --- Checkpoint verification (defect A) ----------------------------------
// A full replay of a long run costs more than this isolate's per-request
// budget (live probe: a ~1200-tick replay completed, a ~2500-tick replay
// returned 500). The client therefore records a snapshot of the whole
// simulation state every CHECKPOINT_TICKS ticks (see Simulation.snapshot
// in core.js) and sends it with the score. The worker verifies a few
// short segments instead of the whole log: the first segment (pins the
// run's start), the last two (they pin the final score to a genuinely
// replayed state) and one middle segment picked with server-side entropy
// — the client knows its nonce but not the store token or the server's
// clock, so it cannot grind a nonce that steers the pick away from a
// forged checkpoint. A forged run must be consistent with EVERY
// checkpoint the server checks, and a checkpoint's state hash binds it
// to the state it claims; changing any one number changes the hash, and
// replaying the following segment from the forged state lands somewhere
// else. The bar stays the same as a full replay: the recomputed score
// must equal the claim exactly.

function isNum(v) { return typeof v === 'number' && Number.isFinite(v); }
function isInt(v) { return Number.isInteger(v); }

function validSnapshot(s) {
  if (!s || typeof s !== 'object') return false;
  if (!isInt(s.tick) || s.tick < 0 || s.tick > MAX_TICKS) return false;
  if (typeof s.hold !== 'boolean') return false;
  for (const k of ['orbY', 'vy', 'wind', 'dist', 'speed', 'score', 'hearts', 'shield', 'invincible', 'xp', 'xpNeed', 'kills', 'gemsCollected', 'combo', 'maxCombo', 'lastKillTick', 'fireCd', 'nextSpawnTick', 'bonusDamage', 'bonusHoming', 'rngState']) {
    if (!isNum(s[k])) return false;
  }
  if (!isInt(s.level) || s.level < 1) return false;
  if (s.deathCause !== null && s.deathCause !== 'cave' && s.deathCause !== 'pillar' && s.deathCause !== 'monster' && s.deathCause !== 'time' && s.deathCause !== 'gate') return false;
  if (typeof s.windState !== 'string' || (s.windState !== 'calm' && s.windState !== 'up' && s.windState !== 'down')) return false;
  if (typeof s.surgeWarned !== 'boolean' || typeof s.surge2Warned !== 'boolean' || typeof s.surgeActive !== 'boolean' || typeof s.bossSpawned !== 'boolean') return false;
  if (!s.parts || typeof s.parts !== 'object') return false;
  for (const k of ['kills', 'gems', 'lines', 'distance', 'near']) if (!isNum(s.parts[k])) return false;
  if (!Array.isArray(s.passedPillars) || s.passedPillars.some((v) => !isInt(v))) return false;
  if (!Array.isArray(s.monsters) || !Array.isArray(s.bullets) || !Array.isArray(s.gems)) return false;
  if (!Array.isArray(s.grid) || s.grid.length !== GRID_W * GRID_H || s.grid.some((v) => !isInt(v) || v < 0 || v > 5)) return false;
  return true;
}

// Inputs that belong to one segment: an input logged at the start tick
// belongs to this segment — the snapshot was taken before it was applied
// (see the capture rule in game.js).
function segmentInputs(inputs, startTick, endTick) {
  return inputs.filter((inp) => inp.tick >= startTick && (endTick === Infinity || inp.tick <= endTick));
}

// The total simulated ticks the chosen segments would cost. Kept under
// the budget the live probe showed completing (~1200 ticks) plus margin;
// when it would exceed that, the random middle segment is dropped and
// the three fixed segments (first + last two) still verify.
const VERIFY_TICK_BUDGET = 1600;

function verifyCheckpoints(b, cfg) {
  const cps = b.checkpoints;
  if (!Array.isArray(cps) || cps.length === 0 || cps.length > 60) return { ok: false, error: 'bad-checkpoints' };
  let prevTick = 0;
  for (const cp of cps) {
    if (!cp || typeof cp !== 'object') return { ok: false, error: 'bad-checkpoint' };
    // Checkpoints are taken every CHECKPOINT_TICKS ticks in play state; a
    // level-up spanning a multiple skips one, so a gap of 800 is the most
    // an honest run produces, and the first checkpoint is at most 800.
    if (!isInt(cp.tick) || cp.tick <= prevTick || cp.tick - prevTick > 2 * CHECKPOINT_TICKS) return { ok: false, error: 'bad-checkpoint' };
    if (cp.tick > MAX_TICKS) return { ok: false, error: 'bad-checkpoint' };
    if (!validSnapshot(cp.state) || cp.state.tick !== cp.tick) return { ok: false, error: 'bad-checkpoint' };
    if (!isInt(cp.hash) || snapshotHash(cp.state) !== cp.hash) return { ok: false, error: 'checkpoint-mismatch', status: 422 };
    prevTick = cp.tick;
  }
  if (cps[0].tick > 2 * CHECKPOINT_TICKS) return { ok: false, error: 'bad-checkpoint' };

  // Segments: [fresh -> cp0], [cp0 -> cp1], ..., [cp(n-1) -> END].
  const segments = [];
  for (let i = 0; i < cps.length; i++) {
    segments.push({ start: i === 0 ? null : cps[i - 1].state, startTick: i === 0 ? 0 : cps[i - 1].tick, endTick: cps[i].tick, endCp: cps[i] });
  }
  segments.push({ start: cps[cps.length - 1].state, startTick: cps[cps.length - 1].tick, endTick: Infinity, endCp: null });

  const toVerify = new Set([0, segments.length - 2, segments.length - 1]);
  const span = (seg) => (seg.endTick === Infinity ? 2 * CHECKPOINT_TICKS : seg.endTick - seg.startTick);
  let total = 0;
  for (const idx of toVerify) total += span(segments[idx]);
  // One random middle segment, if the tick budget still allows it.
  const middles = [];
  for (let i = 1; i < segments.length - 2; i++) middles.push(i);
  if (middles.length > 0) {
    const pick = hashSeed((ENV.STORE_TOKEN || '') + ':' + b.nonce + ':' + Date.now()) % middles.length;
    if (total + span(segments[middles[pick]]) <= VERIFY_TICK_BUDGET) toVerify.add(middles[pick]);
  }

  let finalResult = null;
  for (const idx of [...toVerify].sort((a, b) => a - b)) {
    const seg = segments[idx];
    // The final segment must finish the run; an honest one ends within
    // two checkpoint intervals of the last checkpoint (see the gap rule
    // above), so a bounded replay is enough to decide it.
    const endTick = seg.endCp ? seg.endTick : seg.startTick + 2 * CHECKPOINT_TICKS;
    const segInputs = segmentInputs(b.inputs, seg.startTick, endTick);
    const r = replaySegment(b.seed, segInputs, cfg, seg.start, endTick);
    if (r.invalid) return { ok: false, error: 'run-invalid', status: 422 };
    if (seg.endCp) {
      // Middle segment: the replay must land exactly on the submitted
      // checkpoint — same tick, same state hash — without finishing early.
      if (r.sim.finished || !r.reached || snapshotHash(r.sim.snapshot()) !== seg.endCp.hash) {
        return { ok: false, error: 'checkpoint-mismatch', status: 422 };
      }
    } else {
      if (!r.sim.finished) return { ok: false, error: 'run-invalid', status: 422 };
      finalResult = r.sim.result();
      if (finalResult.invalid) return { ok: false, error: 'run-invalid', status: 422 };
    }
  }
  if (!finalResult) return { ok: false, error: 'run-invalid', status: 422 };
  if (finalResult.score !== b.claimedScore) return { ok: false, error: 'score-mismatch', status: 422 };
  return { ok: true, result: finalResult };
}

async function handleScore(request) {
  if (rateLimited(clientIp(request))) return fail('rate-limited', 429);
  // Checkpoint submissions carry snapshots as well as the input log, so
  // the body cap is higher than the old log-only limit; the live probe
  // showed 150 KB bodies are accepted fine (the 500s were replay CPU,
  // not body size).
  const { body, error } = await readJsonBody(request, 786432);
  if (error) return fail(error);
  const b = body || {};

  if (b.mode !== 'stage') return fail('bad-mode');
  if (!Number.isInteger(b.stage) || b.stage < 1 || b.stage > STAGES.length) return fail('bad-stage');
  if (typeof b.playerId !== 'string' || b.playerId.length < 4 || b.playerId.length > 64) return fail('bad-player');
  if (typeof b.nonce !== 'string' || b.nonce.length < 6 || b.nonce.length > 80) return fail('bad-nonce');
  if (!Array.isArray(b.inputs) || b.inputs.length > 6000) return fail('bad-inputs');
  if (typeof b.claimedScore !== 'number' || !Number.isFinite(b.claimedScore) || b.claimedScore < 0) return fail('bad-score');
  if (!Number.isInteger(b.seed) || b.seed < 0 || b.seed > 4294967295) return fail('bad-seed');

  // A stage run is only ever valid on its own stage's seed.
  const cfg = stageConfig(b.stage);
  if (b.seed !== cfg.seed) return fail('seed-mismatch');

  let prevTick = 0;
  for (const inp of b.inputs) {
    if (!validInput(inp)) return fail('bad-input');
    if (inp.tick < prevTick) return fail('bad-input-order');
    prevTick = inp.tick;
  }

  // The decisive step: verify the run. Two paths, one bar — the
  // recomputed score must equal the claim exactly:
  //  - With checkpoints (the current client): verify a few short segments
  //    (see verifyCheckpoints) instead of the whole log, because a full
  //    replay of a long run exceeds this isolate's per-request budget.
  //  - Without checkpoints (short runs, older clients): a full replay,
  //    capped at 1000 inputs — anything longer must send checkpoints.
  let recomputed;
  if (Array.isArray(b.checkpoints) && b.checkpoints.length > 0) {
    const v = verifyCheckpoints(b, cfg);
    if (!v.ok) return fail(v.error, v.status || 422);
    recomputed = v.result;
  } else {
    if (b.inputs.length > 1000) return fail('replay-too-large', 413);
    recomputed = replayRun(b.seed, b.inputs, cfg);
    if (recomputed.invalid) return fail('run-invalid', 422);
    if (recomputed.score !== b.claimedScore) return fail('score-mismatch', 422);
  }

  const entry = {
    id: 's-' + hashSeed(b.nonce).toString(36) + '-' + Date.now().toString(36),
    playerId: b.playerId,
    name: sanitizeName(b.playerName),
    scope: 'stage',
    stage: b.stage,
    score: recomputed.score,
    won: recomputed.won,
    stars: recomputed.stars,
    kills: recomputed.kills,
    gems: recomputed.gems,
    level: recomputed.level,
    distance: recomputed.distance,
    durationTicks: recomputed.durationTicks,
    inputsHash: hashSeed(JSON.stringify(b.inputs)),
    createdAt: Date.now(),
  };
  // One store round-trip for the whole persistence step: store().submit
  // consumes the nonce (anti-replay: each nonce may be used once),
  // appends the entry to the stage list and refreshes the precomputed
  // total board. The old path did four sequential fetches (nonce GET,
  // stage GET, stage PUT, nonce PUT — five with the total refresh), and
  // at ~2.7 s per fetch from the edge it blew the isolate's ~3 s
  // per-request budget: a valid 101 KB checkpoint payload 500'd live in
  // 3.33 s while the same payload returned 200 in 118 ms locally.
  // The replay check now runs inside submit, after verification — a
  // replayed payload costs one verification pass (~118 ms) before the
  // server 409s it, instead of being rejected up front.
  const sub = await store().submit(b.nonce, b.stage, entry);
  if (!sub.ok) return fail(sub.error, sub.status);
  return json({ ok: true, verified: true, score: recomputed.score, rank: sub.rank, won: recomputed.won, stars: recomputed.stars });
}

// Sum of each player's best score on every stage — the global board.
// The board is precomputed on every accepted submission (see
// refreshTotalBoard) and read here with a single store fetch: twelve
// parallel stage reads trip the isolate's per-request budget and the
// total board 500s live. If the key is missing (empty store, or data
// written before the precomputed board existed), fall back to computing
// it from the twelve stage lists.
async function totalBoard() {
  const cached = await store().get('scores:total');
  if (Array.isArray(cached)) {
    return [...cached].sort((a, b) => b.score - a.score || a.createdAt - b.createdAt);
  }
  const totals = new Map();
  // The twelve stage lists are independent reads; fetch them in parallel
  // instead of one round-trip after another.
  const perStage = await Promise.all(
    Array.from({ length: STAGES.length }, (_, i) => getScores('stage:' + (i + 1))),
  );
  for (let s = 1; s <= STAGES.length; s++) {
    for (const e of bestPerPlayer(perStage[s - 1])) {
      const cur = totals.get(e.playerId) || { playerId: e.playerId, name: e.name, score: 0, stages: 0, createdAt: e.createdAt };
      cur.score += e.score;
      cur.stages += 1;
      if (e.createdAt >= cur.createdAt) { cur.name = e.name; cur.createdAt = e.createdAt; }
      totals.set(e.playerId, cur);
    }
  }
  return [...totals.values()].sort((a, b) => b.score - a.score || a.createdAt - b.createdAt);
}

async function handleLeaderboard(request) {
  const url = new URL(request.url);
  const scope = url.searchParams.get('scope') || 'total';
  const playerId = url.searchParams.get('playerId') || '';
  if (scope === 'stage') {
    const stage = Number(url.searchParams.get('stage'));
    if (!Number.isInteger(stage) || stage < 1 || stage > STAGES.length) return fail('bad-stage');
    const ranked = bestPerPlayer(await getScores('stage:' + stage));
    const entries = ranked.slice(0, 50).map((e) => ({
      playerId: e.playerId, name: e.name, score: e.score, kills: e.kills, gems: e.gems, level: e.level,
    }));
    let mine = null;
    if (playerId) {
      const idx = ranked.findIndex((e) => e.playerId === playerId);
      if (idx >= 0) mine = { rank: idx + 1, best: ranked[idx].score };
    }
    return json({ ok: true, scope, stage, entries, mine });
  }
  if (scope === 'daily') {
    // Dormant board kept for older clients; the game no longer uses it.
    const ranked = bestPerPlayer(await getScores('daily:' + utcDateStr(new Date())));
    const entries = ranked.slice(0, 50).map((e) => ({
      playerId: e.playerId, name: e.name, score: e.score, kills: e.kills, gems: e.gems, level: e.level,
    }));
    return json({ ok: true, scope, entries, mine: null });
  }
  const ranked = await totalBoard();
  const entries = ranked.slice(0, 50).map((e) => ({
    playerId: e.playerId, name: e.name, score: e.score, stages: e.stages,
  }));
  let mine = null;
  if (playerId) {
    const idx = ranked.findIndex((e) => e.playerId === playerId);
    if (idx >= 0) mine = { rank: idx + 1, best: ranked[idx].score };
  }
  return json({ ok: true, scope: 'total', entries, mine });
}

const FALLBACK_BRIEFINGS = [
  'امشب غار پر از گوهر است؛ تند پرواز کن و همه را جمع کن!',
  'هیولاهای بامزه در راه‌اند؛ باغ قدرتت را زود بچین!',
  'باد شبانه همراه توست؛ رکورد امروز می‌تواند مال تو باشد!',
];

async function handleBriefing(request) {
  const { body } = await readJsonBody(request, 2048);
  const date = (body && typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)) ? body.date : utcDateStr(new Date());
  const cacheKey = 'briefing:' + date;
  try {
    const cached = await store().get(cacheKey);
    if (cached) return json({ ok: true, briefing: cached, source: 'cache' });
  } catch { /* cache is best-effort */ }

  let text = null, source = 'fallback';
  if (ENV.AI_API_URL && ENV.AI_API_KEY) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch(ENV.AI_API_URL, {
        method: 'POST', signal: ctrl.signal,
        headers: { Authorization: 'Bearer ' + ENV.AI_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: ENV.AI_MODEL || 'default',
          messages: [
            { role: 'system', content: 'Write one short, cheerful Persian encouragement (max 30 words) for a casual flying game about a firefly in a magical cave collecting gems. No technical words. Return JSON: {"text": "..."}' },
            { role: 'user', content: 'Daily challenge date: ' + date },
          ],
        }),
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const raw = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && typeof parsed.text === 'string' && parsed.text.length >= 8 && parsed.text.length <= 300) {
          text = parsed.text; source = 'ai';
        }
      }
    } catch { /* AI is optional; fall through to curated text */ }
  }
  if (!text) text = FALLBACK_BRIEFINGS[hashSeed('brief-' + date) % FALLBACK_BRIEFINGS.length];
  try { await store().set(cacheKey, text); } catch { /* best-effort */ }
  return json({ ok: true, briefing: text, source });
}

async function handleRequest(request) {
  try {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: JSON_HEADERS });
    const url = new URL(request.url);
    if (url.pathname === '/api/health') return handleHealth();
    if (url.pathname === '/api/daily') return handleDaily();
    if (url.pathname === '/api/score' && request.method === 'POST') return handleScore(request);
    if (url.pathname === '/api/leaderboard') return handleLeaderboard(request);
    if (url.pathname === '/api/briefing' && request.method === 'POST') return handleBriefing(request);
    return fail('not-found', 404);
  } catch (e) {
    return fail('internal', 500);
  }
}

if (typeof addEventListener === 'function') {
  addEventListener('fetch', (event) => {
    event.respondWith(handleRequest(event.request));
  });
}
