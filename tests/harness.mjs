// Loads edge/worker.js the way the Arvan runtime would (fetch-event + env)
// and exposes a tiny HTTP-less client for tests. Also hosts the test bot
// that plays WAVE RIDER through the real Simulation API.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export function loadWorker(envOverrides = {}, fetchImpl) {
  let fetchHandler = null;
  const sandbox = {
    console, URL, Request, Response, Headers, fetch: fetchImpl || fetch, AbortController,
    setTimeout, clearTimeout, Date, Math, JSON, Map, Set, Promise, Error, TypeError,
    addEventListener: (type, fn) => { if (type === 'fetch') fetchHandler = fn; },
  };
  sandbox.env = { STORE_URL: '', STORE_TOKEN: '', AI_API_URL: '', AI_API_KEY: '', EC_URL: 'http://test', ...envOverrides };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(join(root, 'edge/worker.js'), 'utf8'), sandbox);
  if (!fetchHandler) throw new Error('worker did not register fetch handler');

  async function call(method, path, body) {
    const request = new Request('http://test' + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let response;
    const event = { request, respondWith: (p) => { response = p; } };
    fetchHandler(event);
    const res = await response;
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: parsed };
  }
  return { call };
}

export async function loadCore() {
  // pathToFileURL: a bare Windows path (C:\...) is rejected by Node 26's
  // ESM loader (ERR_UNSUPPORTED_ESM_URL_SCHEME); a file:// URL works
  // on both Windows and Linux.
  return import(pathToFileURL(join(root, 'public/js/core.js')).href);
}

// Same sandbox as loadWorker, but loads edge/worker.deploy.js — the
// single file that serves BOTH the API and the game statics — so tests
// can assert on the deploy bundle itself (favicon, caching headers,
// versioned asset URLs) exactly as Arvan will serve it.
export function loadDeploy(envOverrides = {}) {
  let fetchHandler = null;
  const sandbox = {
    console, URL, Request, Response, Headers, fetch, AbortController,
    setTimeout, clearTimeout, Date, Math, JSON, Map, Set, Promise, Error, TypeError,
    addEventListener: (type, fn) => { if (type === 'fetch') fetchHandler = fn; },
  };
  sandbox.env = { STORE_URL: '', STORE_TOKEN: '', AI_API_URL: '', AI_API_KEY: '', EC_URL: 'http://test', ...envOverrides };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(join(root, 'edge/worker.deploy.js'), 'utf8'), sandbox);
  if (!fetchHandler) throw new Error('deploy worker did not register fetch handler');

  async function call(method, path, body) {
    const request = new Request('http://test' + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let response;
    const event = { request, respondWith: (p) => { response = p; } };
    fetchHandler(event);
    const res = await response;
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: parsed, text, headers: res.headers };
  }
  return { call };
}

// Monster dodge, shared by both bots: if the nearest monster ahead is
// close and near the orb's height, shift the flight target away from it
// (a skilled player steers around what the auto-fire has not killed yet),
// clamped inside the cave so the dodge never flies the orb into a wall.
// The Final Boss is never dodged: it is huge and slow, and swerving around
// it pushes the orb into pillars — the guns work on it while the orb holds
// the centre line, and at most one boss hit is tanked.
function dodgeTarget(sim, target) {
  const ox = sim.orbX();
  let best = null, bestDx = Infinity;
  for (const m of sim.monsters) {
    if (m.type === 'boss') continue;
    const dx = m.x - ox;
    if (dx < -20 || dx > 170) continue;
    if (Math.abs(m.y - sim.orbY) > 70) continue;
    if (dx < bestDx) { bestDx = dx; best = m; }
  }
  if (!best) return target;
  const away = best.y >= sim.orbY ? target - 75 : target + 75;
  const ceil = sim.cave.ceilAt(ox + 60) + 30;
  const flr = sim.cave.floorAt(ox + 60) - 30;
  return Math.max(ceil, Math.min(flr, away));
}

// Greedy Power Garden play shared by all bots: place each offer at the
// first spot it fits (any rotation), discard what fits nowhere, resume.
function botResolveLevelup(core, sim, inputs) {
  const { canPlace } = core;
  sim.offers.forEach((offer, i) => {
    if (offer.used) return;
    let inp = null;
    outer:
    for (let rot = 0; rot < 4; rot++) {
      for (let y = 0; y < 6; y++) {
        for (let x = 0; x < 6; x++) {
          if (canPlace(sim.grid, offer.shapeId, rot, x, y)) {
            inp = { tick: sim.tickCount, type: 'place', offer: i, x, y, rot };
            break outer;
          }
        }
      }
    }
    if (!inp) inp = { tick: sim.tickCount, type: 'discard', offer: i };
    inputs.push(inp);
    sim.step([inp]);
  });
  const resume = { tick: sim.tickCount, type: 'resume' };
  inputs.push(resume);
  sim.step([resume]);
}

// A deterministic bot: tracks the cave centre (with simple pillar
// avoidance), places upgrade blocks greedily, and — after `playTicks` —
// lets go of the controls so the run ends and can be submitted honestly
// (unless `suicide` is false, for stage runs that must reach the gate).
// Returns { result, inputs, aliveAt30s } where result matches replayRun.
// The controller is an 18-tick lookahead: it simulates the orb's own
// physics (shared PHYS constants, plus the wind at each predicted tick —
// gusts flip direction per band, so assuming constant wind plans the orb
// into a wall) under hold and under release, and picks whichever landing
// is closer to the target. The heavier v7 physics and the faster scroll
// need that foresight; 12 ticks was enough for v6 and is not anymore.
export function runBot(core, seed, { playTicks = 2700, stage = null, suicide = true } = {}) {
  const { Simulation, PHYS, windAt, ORB_X, ORB_HIT_R } = core;
  const sim = new Simulation(seed, stage);
  const inputs = [];
  let aliveAt30s = false;

  const botTargetY = () => {
    const ox = sim.orbX();
    let target = sim.cave.centerAt(ox + 120);
    // Pillar scan reaches 320 units ahead (~45 ticks at stage speed): the
    // heavier v7 flight needs the warning early, or the swerve comes too
    // late and the orb clips the pillar or the wall behind it. Only the
    // NEAREST pillar steers — taking the max over every pillar in range
    // made the bot swerve for a distant pillar straight into the near one.
    const segLo = Math.floor((ox + 30) / sim.cave.SEG);
    const segHi = Math.floor((ox + 320) / sim.cave.SEG);
    for (let s = segLo; s <= segHi; s++) {
      const p = sim.cave.pillarAt(s);
      if (!p) continue;
      const midx = p.x0 + p.w / 2;
      const c = sim.cave.ceilAt(midx), f = sim.cave.floorAt(midx);
      const gap = f - c;
      if (p.side === 'top') target = Math.max(target, c + gap * p.frac + gap * 0.32);
      else target = Math.min(target, f - gap * p.frac - gap * 0.32);
      break;
    }
    return dodgeTarget(sim, target);
  };

  // Predicts the orb's height after `ticks` ticks, and the first tick at
  // which the flight path would cross a cave wall (Infinity = clean).
  // The old predictor only compared landing heights, so with the heavier
  // v7 physics the orb happily aimed past a target straight through the
  // floor or ceiling on the way there. A choice that crosses a wall loses
  // to one that does not, however close its landing is.
  const predictY = (hold, ticks) => {
    let y = sim.orbY, vy = sim.vy;
    const windMax = sim.p.wind || 0;
    let crash = Infinity;
    for (let i = 0; i < ticks; i++) {
      // The wind at the distance the orb will actually be, not today's
      // wind held constant: a gust boundary inside the lookahead flips
      // the push, and planning against the wrong wind steers into walls.
      const w = windAt(sim.dist + i * sim.speed, windMax);
      vy += (hold ? PHYS.rise : PHYS.fall) + w;
      vy *= PHYS.damp;
      vy = Math.max(PHYS.vyMin, Math.min(PHYS.vyMax, vy));
      y += vy;
      const oxi = sim.dist + i * sim.speed + ORB_X;
      if (y - ORB_HIT_R < sim.cave.ceilAt(oxi) || y + ORB_HIT_R > sim.cave.floorAt(oxi)) {
        crash = i;
        break;
      }
    }
    return { y, crash };
  };

  let guard = 0;
  let lastCheckpointTick = -1;
  const checkpoints = [];
  // Checkpoint capture, exactly the client rule (game.js): a snapshot
  // every CHECKPOINT_TICKS ticks, in play state, while the run is alive.
  const captureCheckpoint = () => {
    if (!sim.finished && sim.state === 'play' && sim.tickCount % core.CHECKPOINT_TICKS === 0 &&
        sim.tickCount !== lastCheckpointTick) {
      lastCheckpointTick = sim.tickCount;
      const snap = sim.snapshot();
      checkpoints.push({ tick: sim.tickCount, state: snap, hash: core.snapshotHash(snap) });
    }
  };
  while (!sim.finished && guard++ < 200000) {
    if (sim.tickCount >= 1800) aliveAt30s = true;
    const tickInputs = [];
    if (sim.state === 'levelup') {
      // Apply each decision immediately (like the real client), so the next
      // placement is checked against the grid that already includes it.
      botResolveLevelup(core, sim, inputs);
    } else if (!suicide || sim.tickCount < playTicks) {
      const target = botTargetY();
      const hold = predictY(true, 18);
      const free = predictY(false, 18);
      // A wall crossing beats a pretty landing: pick the choice that stays
      // inside the cave longest; only if both are equally safe (or equally
      // doomed) does the landing distance to the target decide.
      const wantHold = hold.crash !== free.crash
        ? hold.crash > free.crash
        : Math.abs(hold.y - target) < Math.abs(free.y - target);
      if (wantHold !== sim.hold) {
        const inp = { tick: sim.tickCount, type: 'hold', down: wantHold };
        inputs.push(inp); tickInputs.push(inp);
      }
    } else if (sim.hold) {
      const inp = { tick: sim.tickCount, type: 'hold', down: false };
      inputs.push(inp); tickInputs.push(inp);
    }
    sim.step(tickInputs);
    captureCheckpoint();
  }
  return { result: sim.result(), inputs, aliveAt30s, events: sim.events, checkpoints };
}

// A deliberately mediocre player: only reconsiders the controls every
// ~200 ms (12 ticks), aims at the cave centre with up to ±35 units of aim
// error, and fumbles 6% of its decisions. It never plans around pillars.
// (±35, not ±40: the heavier v7 physics punishes aim error harder, so the
// sloppy-aim allowance was recalibrated again to keep this bot a fair proxy
// for a first-timer rather than a hopeless one.)
// It predicts with the same shared physics (PHYS + current wind) as the
// strong bot — its weakness is slowness and noise, not wrong physics.
// If the physics are fair, this bot must still survive ~20 seconds on its
// hearts. Deterministic: its noise comes from a seeded PRNG.
export function runMediocreBot(core, seed, stage = null) {
  const { Simulation, mulberry32, PHYS } = core;
  const sim = new Simulation(seed, stage);
  const inputs = [];
  const noise = mulberry32((seed ^ 0x5eed) >>> 0);
  let nextDecision = 0;
  const predictY = (hold, ticks) => {
    let y = sim.orbY, vy = sim.vy;
    const w = sim.wind || 0;
    for (let i = 0; i < ticks; i++) {
      vy += (hold ? PHYS.rise : PHYS.fall) + w;
      vy *= PHYS.damp;
      vy = Math.max(PHYS.vyMin, Math.min(PHYS.vyMax, vy));
      y += vy;
    }
    return y;
  };
  let guard = 0;
  let lastCheckpointTick = -1;
  const checkpoints = [];
  const captureCheckpoint = () => {
    if (!sim.finished && sim.state === 'play' && sim.tickCount % core.CHECKPOINT_TICKS === 0 &&
        sim.tickCount !== lastCheckpointTick) {
      lastCheckpointTick = sim.tickCount;
      const snap = sim.snapshot();
      checkpoints.push({ tick: sim.tickCount, state: snap, hash: core.snapshotHash(snap) });
    }
  };
  while (!sim.finished && guard++ < 200000) {
    const tickInputs = [];
    if (sim.state === 'levelup') {
      botResolveLevelup(core, sim, inputs);
    } else if (sim.tickCount >= nextDecision) {
      nextDecision = sim.tickCount + 12;
      const target = dodgeTarget(sim, sim.cave.centerAt(sim.orbX() + 50) + (noise() - 0.5) * 70);
      let wantHold = Math.abs(predictY(true, 12) - target) < Math.abs(predictY(false, 12) - target);
      if (noise() < 0.06) wantHold = !wantHold;
      if (wantHold !== sim.hold) {
        const inp = { tick: sim.tickCount, type: 'hold', down: wantHold };
        inputs.push(inp); tickInputs.push(inp);
      }
    }
    sim.step(tickInputs);
    captureCheckpoint();
  }
  return { result: sim.result(), inputs, checkpoints };
}
