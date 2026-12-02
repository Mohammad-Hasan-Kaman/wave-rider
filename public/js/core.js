// ONE HOP shared deterministic core.
// WAVE RIDER — pure simulation only: no DOM, no fetch, no Date.now, no
// Math.random. The browser game and the Arvan Edge validator run this exact
// code, so a score replayed on the server matches the browser bit for bit.
//
// The game fuses three proven loops:
//   1. One-button wave flight (hold = rise, release = fall) through a cave.
//   2. Survivors: monsters swarm in, the orb auto-fires, kills drop gems,
//      gems fill an XP bar and trigger level-ups.
//   3. Block-puzzle upgrades: each level-up offers 3 coloured blocks to place
//      on a 6x6 Power Garden; full rows/columns clear for big bonuses and
//      each colour family is a different power.
// The main mode is 12 hand-tuned stages: fly to the finish gate with at
// least the target score before the time cap. A run is fully described by
// (seed, input log). Inputs:
//   {tick, type:'hold', down} | {tick, type:'place', offer, x, y, rot}
//   {tick, type:'discard', offer} | {tick, type:'resume'}

export const RULES_VERSION = '7.0.0';

// Wave-flight physics (single source of truth — the sim and the test bot
// both read these). The orb is heavier than in v6: stronger rise and fall
// accelerations, less damping (more momentum/overshoot) and higher speed
// caps, so controlling it takes real timing instead of casual tapping.
export const PHYS = {
  rise: -0.58,   // vy change per tick while holding
  fall: 0.44,    // vy change per tick while released
  damp: 0.972,   // velocity retained per tick (higher = more inertia)
  vyMax: 7.0,    // fastest fall
  vyMin: -6.4,   // fastest rise
};
export const WORLD_W = 960;
export const WORLD_H = 540;
export const ORB_X = 230;          // orb's fixed screen x; the world scrolls
export const ORB_R = 13;            // drawn radius
export const ORB_HIT_R = 10;        // collision radius — smaller than drawn, forgiving
export const GEM_R = 7;             // drawn radius of a normal gem
export const GEM_BIG_R = 10;        // drawn radius of a big gem
// Gem pickup radius: drawn orb + biggest gem + margin. A gem whose centre
// passes this close to the orb (anywhere along either's path this tick) is
// collected — a gem can never visually touch the orb and slip away.
export const COLLECT_R = ORB_R + GEM_BIG_R + 3; // 26
export const GRID_W = 6;
export const GRID_H = 6;
export const MAX_TICKS = 60 * 60 * 30; // 30-minute replay cap
export const START_HEARTS = 3;

// Block colours: 0 red (fire), 1 blue (guard), 2 green (bloom),
// 3 yellow (star), 4 purple (seeker — homing shots)
export const COLOR_NAMES = ['red', 'blue', 'green', 'yellow', 'purple'];

// The whole kill-scoring story, in one public table: a kill pays exactly
// this many base points, times the garden's Star multiplier, times the
// kill-combo multiplier (below), rounded. No other term touches a kill.
export const MONSTER_SCORE = { slime: 10, bat: 20, dart: 15, splitter: 30, brute: 50, boss: 200 };
export const GEM_SCORE = 3;
export const GEM_BIG_SCORE = 10;
export const LINE_SCORE = 250;        // per completed garden row/column
export const LINE_STAR_BONUS = 150;   // extra per line when Star dominates a clear
export const DISCARD_SCORE = 30;
export const HEART_CHANCE = 0.35;     // seeded chance a brute drops a heart
// Kill combo: consecutive kills without taking a hit. The multiplier is a
// step function of the current streak (the kill that starts the streak
// pays x1), and any hit resets the streak to zero.
//   streak 1-4: x1 | 5-9: x1.25 | 10-14: x1.5 | 15-19: x1.75 | 20+: x2
export function comboMult(combo) {
  if (combo >= 20) return 2;
  if (combo >= 15) return 1.75;
  if (combo >= 10) return 1.5;
  if (combo >= 5) return 1.25;
  return 1;
}
// Near-miss: threading past a crystal pillar close enough to feel it.
// Awarded once per pillar, the tick its right edge passes behind the orb,
// when the orb's clearance from the pillar's gap-side edge is under this.
export const NEAR_MISS_SCORE = 25;
export const NEAR_MISS_MAX_GAP = 40;

// --- Seeded RNG (mulberry32) ---
export function mulberry32(seed) {
  let a = seed >>> 0;
  function next() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  // The RNG state is readable/writable so a run snapshot can capture it
  // and a resumed simulation continues the exact same random stream.
  // The arithmetic above is unchanged: same seed, same sequence.
  Object.defineProperty(next, 'state', {
    get() { return a >>> 0; },
    set(v) { a = v >>> 0; },
  });
  return next;
}

export function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function dailySeedFor(dateStr) {
  return hashSeed('waverider-daily-' + dateStr);
}

export function utcDateStr(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function dailyConfig(dateStr) {
  return { seed: dailySeedFor(dateStr) };
}

export function runConfig(seed) {
  return { seed: seed >>> 0 };
}

export function xpNeedFor(level) {
  return 7 + (level - 1) * 5;
}

// --- Stages ---------------------------------------------------------------
// Twelve stages, one clear goal for all of them: reach the finish gate
// (finishDist) alive, with at least targetScore points, before the time
// cap. Difficulty ramps on every axis at once: scroll speed, spawn rate,
// monster mix, pillar density and cave width. Targets are calibrated so
// the strong test bot wins every stage with room to spare and stage 1 is
// finishable by a first-timer (see tests).
export const STAGE_SALT = 'waverider-stage-v1-';
export function stageSeed(id) {
  return hashSeed(STAGE_SALT + id);
}

// Stages are ~40% longer than in v6 (finishDist and time cap both scaled),
// with targets scaled to match. `wind` is the strongest gust acceleration
// a stage can throw at the orb (a whisper of 0.05 on stage 1, so a
// first-timer still learns in near-calm air, then gusts grow stage by
// stage). The cap is 0.36, deliberately below the release fall acceleration
// (PHYS.fall 0.44): a gust may slow the orb's descent to a hover, but it
// can never trap it against a wall — the player always keeps control
// authority.
export const STAGES = [
  { id: 1,  finishDist: 8505,  timeCapTicks: 5103,  targetScore: 665,  speedStart: 2.6,  speedCap: 4.9, speedRamp: 0.00022, spawnBase: 92, spawnMin: 44, dartChance: 0,    splitterChance: 0,    bruteChance: 0,    bruteDistGate: 6000, hpBonus: 0, pillarChance: 0.07, caveHalf: 184, wind: 0.05 },
  { id: 2,  finishDist: 11340, timeCapTicks: 6237,  targetScore: 1610, speedStart: 2.7,  speedCap: 5.3, speedRamp: 0.00024, spawnBase: 86, spawnMin: 40, dartChance: 0,    splitterChance: 0,    bruteChance: 0,    bruteDistGate: 6000, hpBonus: 0, pillarChance: 0.11, caveHalf: 178, wind: 0.08 },
  { id: 3,  finishDist: 14175, timeCapTicks: 7371,  targetScore: 1260, speedStart: 2.8,  speedCap: 5.7, speedRamp: 0.00026, spawnBase: 80, spawnMin: 40, dartChance: 0.12, splitterChance: 0,    bruteChance: 0,    bruteDistGate: 6000, hpBonus: 0, pillarChance: 0.14, caveHalf: 174, wind: 0.14 },
  { id: 4,  finishDist: 17010, timeCapTicks: 8505,  targetScore: 1400, speedStart: 2.9,  speedCap: 6.0, speedRamp: 0.00028, spawnBase: 80, spawnMin: 40, dartChance: 0.13, splitterChance: 0,    bruteChance: 0.15, bruteDistGate: 3000, hpBonus: 0, pillarChance: 0.14, caveHalf: 176, wind: 0.18, boss: true },
  { id: 5,  finishDist: 20790, timeCapTicks: 9639,  targetScore: 2660, speedStart: 3.0,  speedCap: 6.3, speedRamp: 0.00030, spawnBase: 78, spawnMin: 38, dartChance: 0.14, splitterChance: 0.11, bruteChance: 0.15, bruteDistGate: 3000, hpBonus: 0, pillarChance: 0.16, caveHalf: 174, wind: 0.21 },
  { id: 6,  finishDist: 24570, timeCapTicks: 10773, targetScore: 3010, speedStart: 3.05, speedCap: 6.6, speedRamp: 0.00032, spawnBase: 76, spawnMin: 37, dartChance: 0.15, splitterChance: 0.12, bruteChance: 0.16, bruteDistGate: 3000, hpBonus: 0, pillarChance: 0.20, caveHalf: 170, wind: 0.24 },
  { id: 7,  finishDist: 28350, timeCapTicks: 11907, targetScore: 3990, speedStart: 3.1,  speedCap: 6.9, speedRamp: 0.00034, spawnBase: 74, spawnMin: 36, dartChance: 0.16, splitterChance: 0.13, bruteChance: 0.16, bruteDistGate: 3000, hpBonus: 0, pillarChance: 0.22, caveHalf: 166, wind: 0.27 },
  { id: 8,  finishDist: 32130, timeCapTicks: 13041, targetScore: 5670, speedStart: 3.15, speedCap: 7.1, speedRamp: 0.00036, spawnBase: 72, spawnMin: 35, dartChance: 0.18, splitterChance: 0.15, bruteChance: 0.18, bruteDistGate: 2500, hpBonus: 0, pillarChance: 0.24, caveHalf: 162, wind: 0.29, boss: true },
  { id: 9,  finishDist: 35910, timeCapTicks: 14175, targetScore: 6230, speedStart: 3.2,  speedCap: 7.3, speedRamp: 0.00038, spawnBase: 68, spawnMin: 34, dartChance: 0.19, splitterChance: 0.16, bruteChance: 0.17, bruteDistGate: 2500, hpBonus: 0, pillarChance: 0.24, caveHalf: 160, wind: 0.31 },
  { id: 10, finishDist: 41580, timeCapTicks: 15876, targetScore: 6790, speedStart: 3.25, speedCap: 7.6, speedRamp: 0.00040, spawnBase: 66, spawnMin: 34, dartChance: 0.20, splitterChance: 0.17, bruteChance: 0.19, bruteDistGate: 2000, hpBonus: 0, pillarChance: 0.28, caveHalf: 152, wind: 0.33 },
  { id: 11, finishDist: 47250, timeCapTicks: 17577, targetScore: 7770, speedStart: 3.3,  speedCap: 7.9, speedRamp: 0.00042, spawnBase: 64, spawnMin: 33, dartChance: 0.21, splitterChance: 0.18, bruteChance: 0.20, bruteDistGate: 2000, hpBonus: 0, pillarChance: 0.26, caveHalf: 148, wind: 0.35 },
  { id: 12, finishDist: 52920, timeCapTicks: 19278, targetScore: 9240, speedStart: 3.35, speedCap: 8.1, speedRamp: 0.00044, spawnBase: 66, spawnMin: 34, dartChance: 0.20, splitterChance: 0.17, bruteChance: 0.20, bruteDistGate: 1500, hpBonus: 0, pillarChance: 0.24, caveHalf: 147, wind: 0.36, boss: true },
];

// Full config for one stage: its seed plus every simulation parameter.
// Client and worker both build runs from this, so they can never disagree.
// Two surge windows (a denser monster wave + pillar cluster each) sit at
// 30% and 75% of the stage's length and last 1200 units each; they are part
// of the config so the cave, the sim and the renderer all place them at the
// same spots.
export function stageConfig(id) {
  const s = STAGES[id - 1];
  if (!s) return null;
  const surgeX0 = Math.floor(s.finishDist * 0.30);
  const surge2X0 = Math.floor(s.finishDist * 0.75);
  return {
    ...s, seed: stageSeed(id),
    surgeX0, surgeX1: surgeX0 + 1200,
    surge2X0, surge2X1: surge2X0 + 1200,
    surgePillarChance: Math.min(0.6, s.pillarChance * 2),
  };
}

// Where the result card goes next: the following stage after a win, or
// null after a loss or after the final stage (there is no stage 13).
export function nextStageId(stageId, won) {
  if (!won) return null;
  return stageId < STAGES.length ? stageId + 1 : null;
}

// 1 star for a win, 2 from 135% of target, 3 from 175%.
export function starsFor(stage, score, won) {
  if (!won || !stage) return 0;
  if (score >= Math.ceil(stage.targetScore * 1.75)) return 3;
  if (score >= Math.ceil(stage.targetScore * 1.35)) return 2;
  return 1;
}

// Default (stage-free) simulation parameters — the original gentle endless
// tuning, kept for tests and free flight.
const DEFAULT_PARAMS = {
  finishDist: Infinity, timeCapTicks: Infinity, targetScore: 0,
  speedStart: 2.6, speedCap: 5.2, speedRamp: 0.00028,
  spawnBase: 84, spawnMin: 40,
  dartChance: 0, splitterChance: 0, bruteChance: 0.16, bruteDistGate: 6000,
  hpBonus: 0, pillarChance: 0.13, caveHalf: 178,
};

// --- Segment geometry (pure math; used by the swept gem-pickup check) ---
export function pointSegDist(px, py, ax, ay, bx, by) {
  const abx = bx - ax, aby = by - ay;
  const len2 = abx * abx + aby * aby;
  let t = len2 > 0 ? ((px - ax) * abx + (py - ay) * aby) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const dx = px - (ax + abx * t), dy = py - (ay + aby * t);
  return Math.sqrt(dx * dx + dy * dy);
}

// Minimum distance between two segments, via the four endpoint distances.
// Per-tick motions in this game are far shorter than COLLECT_R, so segments
// can never cross mid-way without an endpoint coming within range — the
// endpoint minimum is exact for every case that can occur here.
export function segSegDist(ax, ay, bx, by, cx, cy, dx, dy) {
  return Math.min(
    pointSegDist(ax, ay, cx, cy, dx, dy),
    pointSegDist(bx, by, cx, cy, dx, dy),
    pointSegDist(cx, cy, ax, ay, bx, by),
    pointSegDist(dx, dy, ax, ay, bx, by),
  );
}

// --- Deterministic sine table (avoids cross-engine Math.sin drift) ---
const SIN_TABLE = [];
for (let i = 0; i < 256; i++) SIN_TABLE.push(Math.round(Math.sin((i / 256) * Math.PI * 2) * 1000) / 1000);
export function sinTick(tick, period) {
  const idx = Math.floor((tick * 256) / period) % 256;
  return SIN_TABLE[(idx + 256) % 256];
}

// --- Wind gusts: a pure function of distance, so client and server agree ---
// Bands of 1400 world units; the first 700 of each band (from band 1 on —
// the opening stretch is always calm) may gust. The DIRECTION flips every
// band (band 1 pushes down, band 2 up, band 3 down, ...) while the strength
// is a hash of the band index, scaled by the stage's `wind` cap and ramped
// in and out over 120 units at the band edges, so a gust never starts with
// a shove. A player can read the next gust from the one before it.
// Positive wind pushes the orb DOWN (adds to vy), negative pushes it UP.
export function windAt(dist, windMax) {
  if (!windMax || dist < 1400) return 0;
  const BAND = 1400, GUST = 700, RAMP = 120;
  const band = Math.floor(dist / BAND);
  const inBand = dist - band * BAND;
  if (inBand >= GUST) return 0;
  let h = (Math.imul(band + 1, 2654435761) ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 2246822519);
  h = (Math.imul(h ^ (h >>> 13), 3266489917) ^ (h >>> 16)) >>> 0;
  const mag = h / 4294967296; // 0..1 — strength only, direction comes from the band
  const sign = band % 2 === 1 ? 1 : -1; // direction alternates every band
  const ramp = Math.min(1, inBand / RAMP, (GUST - inBand) / RAMP);
  return sign * mag * windMax * ramp;
}

// --- Cave generation: pure functions of world x, shared by sim + renderer ---
export function makeCave(seed, opts = {}) {
  const SEG = 150;
  const halfBase = opts.halfBase !== undefined ? opts.halfBase : 178;
  const shrinkRate = opts.shrinkRate !== undefined ? opts.shrinkRate : 0.0008;
  const pillarChance = opts.pillarChance !== undefined ? opts.pillarChance : 0.13;
  const surgeX0 = opts.surgeX0 !== undefined ? opts.surgeX0 : Infinity;
  const surgeX1 = opts.surgeX1 !== undefined ? opts.surgeX1 : -Infinity;
  const surge2X0 = opts.surge2X0 !== undefined ? opts.surge2X0 : Infinity;
  const surge2X1 = opts.surge2X1 !== undefined ? opts.surge2X1 : -Infinity;
  const surgePillarChance = opts.surgePillarChance !== undefined ? opts.surgePillarChance : pillarChance;
  function h1(n) {
    let x = (Math.imul(n, 2654435761) ^ seed) >>> 0;
    x = Math.imul(x ^ (x >>> 16), 2246822519);
    x = Math.imul(x ^ (x >>> 13), 3266489917);
    x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
  }
  function smooth(f) { return f * f * (3 - 2 * f); }
  function interp(x, fn) {
    const seg = Math.floor(x / SEG);
    const f = smooth((x - seg * SEG) / SEG);
    return fn(seg) + (fn(seg + 1) - fn(seg)) * f;
  }
  function centerAt(x) {
    return interp(x, (s) => 270 + (h1(s * 2 + 11) - 0.5) * 150);
  }
  function halfAt(x) {
    const shrink = Math.min(30, Math.max(0, x) * shrinkRate);
    return interp(x, (s) => halfBase - shrink + (h1(s * 3 + 7) - 0.5) * 18);
  }
  function ceilAt(x) { return centerAt(x) - halfAt(x); }
  function floorAt(x) { return centerAt(x) + halfAt(x); }
  // Obstacle crystal pillar inside segment s, or null. Deterministic per seg.
  // Inside either surge window pillars are twice as likely (the surge's
  // pillar cluster) — the segment centre decides, so sim and renderer agree.
  function pillarAt(s) {
    if (s < 7) return null;
    const segMidX = s * SEG + SEG / 2;
    const inSurge = (segMidX >= surgeX0 && segMidX < surgeX1) ||
      (segMidX >= surge2X0 && segMidX < surge2X1);
    const chance = inSurge ? surgePillarChance : pillarChance;
    if (h1(s * 5 + 23) >= chance) return null;
    const side = h1(s * 7 + 29) < 0.5 ? 'top' : 'bottom';
    const frac = 0.30 + 0.18 * h1(s * 11 + 31);
    const x0 = s * SEG + (SEG - 36) / 2 + (h1(s * 13 + 37) - 0.5) * 30;
    return { seg: s, x0, w: 36, side, frac };
  }
  return { SEG, centerAt, halfAt, ceilAt, floorAt, pillarAt };
}

// --- Block shapes (polyominoes as [x, y] cell lists) ---
export const SHAPES = [
  [[0, 0], [1, 0]],                                  // domino
  [[0, 0], [1, 0], [2, 0]],                          // bar 3
  [[0, 0], [0, 1], [1, 1]],                          // corner 3
  [[0, 0], [1, 0], [0, 1], [1, 1]],                  // square
  [[0, 0], [1, 0], [2, 0], [1, 1]],                  // T
  [[0, 0], [0, 1], [0, 2], [1, 2]],                  // L
  [[1, 0], [2, 0], [0, 1], [1, 1]],                  // S
  [[0, 0], [1, 0], [2, 0], [3, 0]],                  // bar 4
  [[1, 0], [0, 1], [1, 1], [2, 1], [1, 2]],          // plus
  [[0, 0], [1, 0], [0, 1], [1, 1], [0, 2]],          // P
  [[0, 0], [1, 0], [1, 1], [2, 1], [2, 2]],          // stairs
];

export function rotatedCells(shapeId, rot) {
  let cells = SHAPES[shapeId].map(([x, y]) => [x, y]);
  const turns = ((rot % 4) + 4) % 4;
  for (let i = 0; i < turns; i++) {
    cells = cells.map(([x, y]) => [y, -x]);
    const minX = Math.min(...cells.map((c) => c[0]));
    const minY = Math.min(...cells.map((c) => c[1]));
    cells = cells.map(([x, y]) => [x - minX, y - minY]);
  }
  return cells;
}

// The exact footprint a placement with this rotation would occupy — the
// garden's rotation preview and the placement highlight both draw this.
export function rotatedFootprint(shapeId, rot, px = 0, py = 0) {
  return rotatedCells(shapeId, rot).map(([x, y]) => [px + x, py + y]);
}

export function canPlace(grid, shapeId, rot, px, py) {
  const cells = rotatedCells(shapeId, rot);
  for (const [cx, cy] of cells) {
    const x = px + cx, y = py + cy;
    if (x < 0 || y < 0 || x >= GRID_W || y >= GRID_H) return false;
    if (grid[y * GRID_W + x] !== 0) return false;
  }
  return true;
}

// --- The simulation ---
export class Simulation {
  constructor(seed, stage = null) {
    this.seed = seed >>> 0;
    this.stage = stage || null;
    this.stageId = stage ? stage.id : null;
    this.p = { ...DEFAULT_PARAMS, ...(stage || {}) };
    this.rng = mulberry32(this.seed);
    this.cave = makeCave(this.seed, {
      halfBase: this.p.caveHalf, pillarChance: this.p.pillarChance,
      surgeX0: this.p.surgeX0, surgeX1: this.p.surgeX1,
      surge2X0: this.p.surge2X0, surge2X1: this.p.surge2X1,
      surgePillarChance: this.p.surgePillarChance,
    });
    this.tickCount = 0;
    this.state = 'play'; // 'play' | 'levelup'
    this.finished = false;
    this.won = false;
    this.invalidInput = false;
    this.hold = false;
    this.orbY = 270;
    this.vy = 0;
    this.wind = 0;          // gust acceleration applied this tick (0 = calm)
    this.windState = 'calm'; // 'calm' | 'up' | 'down' — drives the wind banner
    this.surgeWarned = false;  // the first surge banner fires exactly once per run
    this.surge2Warned = false; // the second surge banner fires exactly once per run
    this.surgeActive = false;  // true while the orb flies either surge window
    this.dist = 0;
    this.speed = this.p.speedStart;
    this.score = 0;
    // Score breakdown: every point the sim awards lands in exactly one of
    // these buckets, and the four buckets always sum to `score`. The game
    // over card prints them verbatim.
    this.parts = { kills: 0, gems: 0, lines: 0, distance: 0, near: 0 };
    this.hearts = START_HEARTS;
    this.deathCause = null; // 'cave' | 'pillar' | 'monster' on a fatal hit, 'time' | 'gate' on a scoreless finish; null while the run is alive or won
    this.shield = 0;
    this.invincible = 0;
    this.xp = 0;
    this.level = 1;
    this.xpNeed = xpNeedFor(1);
    this.kills = 0;
    this.gemsCollected = 0;
    this.combo = 0;
    this.maxCombo = 0;
    this.lastKillTick = -100000;
    this.passedPillars = new Set(); // pillar segments already judged for near-miss
    this.bossSpawned = false;       // boss stages (4, 8, 12) spawn exactly one boss
    this.monsters = [];
    this.bullets = [];
    this.gems = [];
    this.fireCd = 0;
    this.nextSpawnTick = 95;
    this.grid = new Array(GRID_W * GRID_H).fill(0);
    this.offers = null;
    this.bonusDamage = 0;
    this.bonusHoming = 0;
    this.events = [];
    this.stats = this.computeStats();
  }

  orbX() { return this.dist + ORB_X; }

  computeStats() {
    let red = 0, blue = 0, green = 0, yellow = 0, purple = 0;
    for (const c of this.grid) {
      if (c === 1) red++; else if (c === 2) blue++; else if (c === 3) green++;
      else if (c === 4) yellow++; else if (c === 5) purple++;
    }
    return {
      counts: { red, blue, green, yellow, purple },
      damage: 1 + Math.floor(red / 5) + this.bonusDamage,
      fireInterval: Math.max(9, 24 - Math.floor(red * 0.7)),
      maxHearts: Math.min(5, START_HEARTS + Math.floor(blue / 10)),
      invincibleAfterHit: 90 + blue * 4,
      magnetR: 90 + green * 6,
      scoreMult: 1 + yellow * 0.05,
      // Seeker (purple): shots curve toward the nearest monster. One level
      // per 5 garden cells, plus one per Seeker-dominated line clear.
      homing: Math.floor(purple / 5) + this.bonusHoming,
    };
  }

  // Award points into exactly one breakdown bucket. Kills, gems and garden
  // points pass through the Star multiplier; distance and near-miss never do.
  addScore(base, part, useMult = true) {
    const pts = useMult ? Math.round(base * this.stats.scoreMult) : base;
    this.score += pts;
    this.parts[part] += pts;
    return pts;
  }

  drainEvents() {
    const ev = this.events;
    this.events = [];
    return ev;
  }

  // Advance exactly one tick, applying this tick's inputs first.
  step(inputs) {
    if (this.finished) return;
    if (this.state === 'levelup') {
      for (const inp of inputs || []) this.applyLevelupInput(inp);
      return;
    }
    for (const inp of inputs || []) {
      if (inp.type === 'hold') this.hold = !!inp.down;
      else this.invalidInput = true; // grid inputs never occur mid-flight
    }
    this.advanceTick();
  }

  applyLevelupInput(inp) {
    if (inp.type === 'place') {
      const offer = this.offers && this.offers[inp.offer];
      if (!offer || offer.used || !canPlace(this.grid, offer.shapeId, inp.rot, inp.x, inp.y)) {
        this.invalidInput = true;
        return;
      }
      const cells = rotatedCells(offer.shapeId, inp.rot);
      for (const [cx, cy] of cells) this.grid[(inp.y + cy) * GRID_W + (inp.x + cx)] = offer.color + 1;
      offer.used = true;
      this.events.push({ type: 'place', color: offer.color });
      this.refreshStats(true);
      this.checkClears();
    } else if (inp.type === 'discard') {
      const offer = this.offers && this.offers[inp.offer];
      if (!offer || offer.used) { this.invalidInput = true; return; }
      offer.used = true;
      const pts = this.addScore(DISCARD_SCORE, 'lines');
      this.events.push({ type: 'discard', points: pts });
    } else if (inp.type === 'resume') {
      this.offers = null;
      this.state = 'play';
      this.events.push({ type: 'resume' });
    } else if (inp.type === 'hold') {
      this.hold = !!inp.down; // harmless: remember the held state
    } else {
      this.invalidInput = true;
    }
  }

  refreshStats(healOnMaxIncrease) {
    const prevMax = this.stats.maxHearts;
    this.stats = this.computeStats();
    if (healOnMaxIncrease && this.stats.maxHearts > prevMax) {
      this.hearts = Math.min(this.stats.maxHearts, this.hearts + (this.stats.maxHearts - prevMax));
    }
    if (this.hearts > this.stats.maxHearts) this.hearts = this.stats.maxHearts;
  }

  checkClears() {
    const cleared = new Set();
    let lines = 0;
    for (let y = 0; y < GRID_H; y++) {
      let full = true;
      for (let x = 0; x < GRID_W; x++) if (this.grid[y * GRID_W + x] === 0) { full = false; break; }
      if (full) { lines++; for (let x = 0; x < GRID_W; x++) cleared.add(y * GRID_W + x); }
    }
    for (let x = 0; x < GRID_W; x++) {
      let full = true;
      for (let y = 0; y < GRID_H; y++) if (this.grid[y * GRID_W + x] === 0) { full = false; break; }
      if (full) { lines++; for (let y = 0; y < GRID_H; y++) cleared.add(y * GRID_W + x); }
    }
    if (!lines) return;
    const counts = [0, 0, 0, 0, 0];
    for (const idx of cleared) counts[this.grid[idx] - 1]++;
    let dominant = 0;
    for (let c = 1; c < 5; c++) if (counts[c] > counts[dominant]) dominant = c;
    // The reward object states exactly what was applied — the client turns
    // it into the celebration banner verbatim, so the words can never
    // promise more than the simulation actually granted. `points` is the
    // line-clear score only; a Star (yellow) bonus is reported separately
    // in bonusAmount, so points + bonusAmount is the total for that family.
    const pts = this.addScore(LINE_SCORE * lines, 'lines');
    const reward = { lines, dominant, points: pts, bonusKind: null, bonusAmount: 0 };
    if (dominant === 0) {
      this.bonusDamage += lines;
      reward.bonusKind = 'damage'; reward.bonusAmount = lines;
    } else if (dominant === 1) {
      this.shield += lines;
      reward.bonusKind = 'shield'; reward.bonusAmount = lines;
    } else if (dominant === 2) {
      const before = this.hearts;
      this.hearts = Math.min(this.stats.maxHearts, this.hearts + lines);
      reward.bonusKind = 'heal'; reward.bonusAmount = this.hearts - before;
    } else if (dominant === 3) {
      reward.bonusKind = 'points'; reward.bonusAmount = this.addScore(LINE_STAR_BONUS * lines, 'lines');
    } else {
      this.bonusHoming += lines;
      reward.bonusKind = 'homing'; reward.bonusAmount = lines;
    }
    for (const idx of cleared) this.grid[idx] = 0;
    this.refreshStats(false);
    this.events.push({ type: 'clear', cells: [...cleared], points: pts, dominant, lines, reward });
  }

  // Does this shape fit anywhere on the garden, in any rotation?
  offerFitsAnywhere(shapeId) {
    for (let rot = 0; rot < 4; rot++) {
      for (let y = 0; y < GRID_H; y++) {
        for (let x = 0; x < GRID_W; x++) {
          if (canPlace(this.grid, shapeId, rot, x, y)) return true;
        }
      }
    }
    return false;
  }

  genOffer() {
    // One draw for the shape, one for the colour — exactly as before, so
    // the deterministic stream (and therefore every spawn, gem and drop
    // after this level-up) is unchanged. If the drawn shape fits nowhere
    // on the current garden, scan the remaining shapes in order instead
    // of drawing again: a level-up never deals a block the player cannot
    // place at all, as long as any shape fits. If nothing fits, fall back
    // to the domino, the smallest piece; on a nearly-full garden the +30
    // discard is always available, so a level-up always yields something
    // usable.
    const drawn = Math.floor(this.rng() * SHAPES.length);
    const roll = this.rng();
    const color = roll < 0.26 ? 0 : roll < 0.48 ? 1 : roll < 0.70 ? 2 : roll < 0.86 ? 3 : 4;
    for (let k = 0; k < SHAPES.length; k++) {
      const shapeId = (drawn + k) % SHAPES.length;
      if (this.offerFitsAnywhere(shapeId)) return { shapeId, color, used: false };
    }
    return { shapeId: 0, color, used: false };
  }

  enterLevelup() {
    this.state = 'levelup';
    this.offers = [this.genOffer(), this.genOffer(), this.genOffer()];
    this.events.push({ type: 'levelup', level: this.level });
  }

  hit(source) {
    if (this.invincible > 0 || this.finished) return;
    const ox = this.orbX();
    if (this.shield > 0) {
      this.shield--;
      this.invincible = 70;
      this.events.push({ type: 'block', x: ox, y: this.orbY });
      return;
    }
    this.hearts--;
    // A hit breaks the kill combo: the streak (and its multiplier) resets.
    this.combo = 0;
    this.invincible = this.stats.invincibleAfterHit;
    this.events.push({ type: 'hurt', x: ox, y: this.orbY, hearts: this.hearts, source });
    if (this.hearts <= 0) {
      this.finished = true;
      this.deathCause = source;
      this.events.push({ type: 'gameover', score: this.score });
    }
  }

  spawnMonster() {
    const rng = this.rng;
    const p = this.p;
    let type = 'slime';
    if (this.dist < 1500 && this.kills === 0 && this.monsters.length === 0) {
      type = 'bat'; // the opener is always a bat: one hit, quick first kill
    } else {
      const roll = rng();
      const pBrute = this.dist > p.bruteDistGate ? p.bruteChance : 0;
      if (roll < pBrute) type = 'brute';
      else if (roll < pBrute + p.dartChance) type = 'dart';
      else if (roll < pBrute + p.dartChance + p.splitterChance) type = 'splitter';
      else if (roll < pBrute + p.dartChance + p.splitterChance + 0.38) type = 'bat';
    }
    const conf = {
      bat: { hp: 1, r: 12, vx: 0.85 },
      dart: { hp: 1, r: 9, vx: 1.55 },
      slime: { hp: (this.dist > 12000 ? 3 : 2) + p.hpBonus, r: 15, vx: 0.5 },
      splitter: { hp: 3 + p.hpBonus, r: 17, vx: 0.45 },
      brute: { hp: 6 + p.hpBonus, r: 23, vx: 0.28 },
    }[type];
    const x = this.dist + WORLD_W + 50;
    const spread = Math.max(30, this.cave.halfAt(x) * 2 - 80);
    const baseY = this.cave.centerAt(x) + (rng() - 0.5) * spread;
    this.monsters.push({
      type, hp: conf.hp, maxHp: conf.hp, r: conf.r,
      x, baseY, y: baseY, vx: conf.vx + rng() * 0.3,
      phase: Math.floor(rng() * 256),
    });
  }

  killMonster(m) {
    this.kills++;
    // Kill combo: consecutive kills without taking a hit, within 200 ticks
    // of each other. The streak sets the combo multiplier (comboMult) and
    // the kill pays base × Star multiplier × combo multiplier, rounded.
    this.combo = (this.tickCount - this.lastKillTick <= 200) ? this.combo + 1 : 1;
    this.lastKillTick = this.tickCount;
    this.maxCombo = Math.max(this.maxCombo, this.combo);
    const base = MONSTER_SCORE[m.type];
    const cMult = comboMult(this.combo);
    const pts = this.addScore(base * cMult, 'kills');
    this.events.push({
      type: 'kill', x: m.x, y: m.y, monster: m.type, combo: this.combo,
      base, mult: this.stats.scoreMult * cMult, comboMult: cMult, points: pts,
    });
    // A splitter bursts into two small slimes where it died.
    if (m.type === 'splitter') {
      for (const sgn of [-1, 1]) {
        this.monsters.push({
          type: 'slime', mini: true, hp: 1, maxHp: 1, r: 11,
          x: m.x + sgn * 16, baseY: m.y + sgn * 14, y: m.y + sgn * 14,
          vx: 0.7, phase: Math.floor(this.rng() * 256),
        });
      }
    }
    const dropKinds = m.type === 'boss'
      ? ['gem', 'gem', 'gem', 'gem', 'big', 'big']
      : m.type === 'brute'
        ? ['gem', 'gem', 'gem', 'big']
        : m.type === 'bat' || m.type === 'dart' ? ['gem'] : ['gem', 'gem'];
    for (const kind of dropKinds) {
      this.gems.push({
        kind, xp: kind === 'big' ? 3 : 1,
        x: m.x + (this.rng() - 0.5) * 34, y: m.y + (this.rng() - 0.5) * 34,
        phase: Math.floor(this.rng() * 256),
        pull: 0, // current magnet pull speed; accelerates while in range
      });
    }
    // Brutes sometimes drop a heart pickup (seeded roll); a boss always does.
    if ((m.type === 'brute' && this.rng() < HEART_CHANCE) || m.type === 'boss') {
      this.gems.push({
        kind: 'heart', xp: 0,
        x: m.x, y: m.y, phase: Math.floor(this.rng() * 256), pull: 0,
      });
    }
  }

  finishRun(won, reason) {
    this.won = won;
    this.finished = true;
    if (!won) this.deathCause = reason;
    this.events.push({ type: 'finish', won, reason, score: this.score });
    this.events.push({ type: 'gameover', score: this.score });
  }

  advanceTick() {
    this.tickCount++;
    if (this.tickCount >= this.p.timeCapTicks) {
      this.finishRun(false, 'time');
      return;
    }
    const ox = this.orbX();
    const startOrbY = this.orbY; // orb position at tick start (swept checks)

    // Scroll & distance score (1 point per 14 units, never multiplied).
    this.speed = Math.min(this.p.speedCap, this.p.speedStart + this.tickCount * this.p.speedRamp);
    const prevDist = this.dist;
    this.dist += this.speed;
    const distPts = Math.floor(this.dist / 14) - Math.floor(prevDist / 14);
    this.score += distPts;
    this.parts.distance += distPts;

    // Finish gate: the stage ends the moment the orb crosses it; the win
    // is decided by the score at that instant.
    if (this.dist >= this.p.finishDist) {
      this.finishRun(this.score >= this.p.targetScore, 'gate');
      return;
    }

    // Surges: at 30% and again at 75% of the stage a denser monster wave +
    // pillar cluster arrives, each announced once with a banner event the UI
    // turns into a warning. Spawns run at half interval while a surge lasts.
    const inSurge1 = this.stage && this.dist >= this.p.surgeX0 && this.dist < this.p.surgeX1;
    const inSurge2 = this.stage && this.dist >= this.p.surge2X0 && this.dist < this.p.surge2X1;
    this.surgeActive = !!(inSurge1 || inSurge2);
    if (inSurge1 && !this.surgeWarned) {
      this.surgeWarned = true;
      this.events.push({ type: 'surge', which: 1, x: ox, y: this.orbY });
    }
    if (inSurge2 && !this.surge2Warned) {
      this.surge2Warned = true;
      this.events.push({ type: 'surge', which: 2, x: ox, y: this.orbY });
    }

    // Wave physics: hold to rise, release to fall. The orb is heavy now —
    // strong accelerations, weak damping (momentum overshoots) and high
    // caps make the flight demand real timing, and the wind gusts (a pure
    // function of distance, so replays agree) shove it up or down, flipping
    // direction every band. Stage 1 has only a whisper of wind, so a
    // first-timer still learns in near-calm air.
    this.wind = windAt(this.dist, this.p.wind || 0);
    const wState = this.wind > 0.15 ? 'down' : this.wind < -0.15 ? 'up' : 'calm';
    if (wState !== this.windState) {
      this.windState = wState;
      if (wState !== 'calm') this.events.push({ type: 'wind', dir: wState, strength: this.wind });
    }
    this.vy += (this.hold ? PHYS.rise : PHYS.fall) + this.wind;
    this.vy *= PHYS.damp;
    if (this.vy > PHYS.vyMax) this.vy = PHYS.vyMax;
    if (this.vy < PHYS.vyMin) this.vy = PHYS.vyMin;
    this.orbY += this.vy;

    if (this.invincible > 0) this.invincible--;

    // Cave walls: one hit per contact, then clamp the orb back inside so it
    // can never drift out of the cave while invincible.
    const ceil = this.cave.ceilAt(ox), flr = this.cave.floorAt(ox);
    if (this.orbY - ORB_HIT_R < ceil || this.orbY + ORB_HIT_R > flr) {
      this.hit('cave');
      this.orbY = Math.max(ceil + ORB_HIT_R, Math.min(flr - ORB_HIT_R, this.orbY));
      if (this.orbY <= ceil + ORB_HIT_R && this.vy < 0) this.vy = 0;
      if (this.orbY >= flr - ORB_HIT_R && this.vy > 0) this.vy = 0;
    }

    // Crystal pillars.
    const segLo = Math.floor((ox - 50) / this.cave.SEG);
    const segHi = Math.floor((ox + 50) / this.cave.SEG);
    for (let s = segLo; s <= segHi && !this.finished; s++) {
      const p = this.cave.pillarAt(s);
      if (!p) continue;
      const midx = p.x0 + p.w / 2;
      const c = this.cave.ceilAt(midx), f = this.cave.floorAt(midx);
      const gap = f - c;
      const y0 = p.side === 'top' ? c : f - gap * p.frac;
      const y1 = p.side === 'top' ? c + gap * p.frac : f;
      const nx = Math.max(p.x0, Math.min(ox, p.x0 + p.w));
      const ny = Math.max(y0, Math.min(this.orbY, y1));
      const dx = ox - nx, dy = this.orbY - ny;
      const collided = dx * dx + dy * dy < ORB_HIT_R * ORB_HIT_R;
      if (collided) this.hit('pillar');
      // Near-miss: once, the tick this pillar's right edge passes behind
      // the orb, if the orb threaded close past its gap-side edge without
      // touching it. Deterministic: judged from the same geometry as the
      // collision test, so client and server always agree.
      if (!this.passedPillars.has(s) && p.x0 + p.w < ox) {
        this.passedPillars.add(s);
        if (!collided) {
          const edge = p.side === 'top' ? y1 : y0;
          const clearance = p.side === 'top' ? this.orbY - edge : edge - this.orbY;
          if (clearance >= 0 && clearance < NEAR_MISS_MAX_GAP) {
            // Flat +25, never multiplied: the score table promises exactly
            // 25 for threading a pillar, like the flat distance points.
            const pts = this.addScore(NEAR_MISS_SCORE, 'near', false);
            this.events.push({ type: 'nearmiss', x: p.x0 + p.w, y: this.orbY, points: pts });
          }
        }
      }
    }
    if (this.finished) return;

    // Boss: stages 4, 8 and 12 each guard their finish with one big brute.
    // It spawns once, 2200 units before the gate, off-screen to the right,
    // with a warning event the UI turns into a boss banner.
    if (this.stage && this.stage.boss && !this.bossSpawned && this.dist >= this.stage.finishDist - 2200) {
      this.bossSpawned = true;
      const bx = this.dist + WORLD_W + 50;
      const by = this.cave.centerAt(bx);
      const hp = 26 + this.p.hpBonus * 2;
      this.monsters.push({
        type: 'boss', hp, maxHp: hp, r: 34,
        x: bx, baseY: by, y: by, vx: 0.22, phase: Math.floor(this.rng() * 256),
      });
      this.events.push({ type: 'boss', x: bx, y: by });
    }

    // Monster spawns. During the surge the wave comes twice as fast
    // (interval halved, still never below the stage's spawn floor).
    if (this.tickCount >= this.nextSpawnTick) {
      this.spawnMonster();
      const base = Math.max(this.p.spawnMin, this.p.spawnBase - Math.floor(this.dist / 1400));
      const interval = this.surgeActive ? Math.max(this.p.spawnMin, Math.floor(base / 2)) : base;
      this.nextSpawnTick = this.tickCount + interval + Math.floor(this.rng() * 14);
    }

    // Monster movement. Darts zigzag hard and fast; bats flutter; the rest
    // mostly drift with the cave.
    for (const m of this.monsters) {
      m.x -= m.vx;
      const wob = {
        bat: { amp: 16, idx: 3 }, dart: { amp: 30, idx: 6 },
        splitter: { amp: 7, idx: 2 }, brute: { amp: 4, idx: 1 }, slime: { amp: 5, idx: 1 },
        boss: { amp: 3, idx: 1 },
      }[m.type];
      m.y = m.baseY + sinTick(this.tickCount * wob.idx + m.phase, 84) * wob.amp;
    }
    this.monsters = this.monsters.filter((m) => m.x > this.dist - 90);

    // Auto-fire at the nearest monster in range.
    if (this.fireCd > 0) this.fireCd--;
    if (this.fireCd <= 0) {
      let target = null, best = 430 * 430;
      for (const m of this.monsters) {
        const dx = m.x - ox, dy = m.y - this.orbY;
        const d2 = dx * dx + dy * dy;
        if (d2 < best) { best = d2; target = m; }
      }
      if (target) {
        const dx = target.x - ox, dy = target.y - this.orbY;
        const len = Math.sqrt(dx * dx + dy * dy) || 1;
        this.bullets.push({ x: ox + ORB_R, y: this.orbY, vx: (dx / len) * 11.5, vy: (dy / len) * 11.5, life: 46 });
        this.fireCd = this.stats.fireInterval;
        this.events.push({ type: 'shoot', x: ox + ORB_R, y: this.orbY });
      }
    }

    // Bullets. With a Seeker (homing) level, each bullet first steers its
    // velocity toward the nearest monster — vector blending with sqrt
    // only, so replays stay bit-exact on every engine.
    const deadMonsters = new Set();
    const liveBullets = [];
    for (const b of this.bullets) {
      if (this.stats.homing > 0) {
        let tgt = null, bd = Infinity;
        for (const m of this.monsters) {
          if (deadMonsters.has(m)) continue;
          const dx = m.x - b.x, dy = m.y - b.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < bd) { bd = d2; tgt = m; }
        }
        if (tgt) {
          const dx = tgt.x - b.x, dy = tgt.y - b.y;
          const len = Math.sqrt(dx * dx + dy * dy) || 1;
          const k = Math.min(0.5, 0.09 * this.stats.homing);
          b.vx += ((dx / len) * 11.5 - b.vx) * k;
          b.vy += ((dy / len) * 11.5 - b.vy) * k;
          const vl = Math.sqrt(b.vx * b.vx + b.vy * b.vy) || 1;
          b.vx = (b.vx / vl) * 11.5;
          b.vy = (b.vy / vl) * 11.5;
        }
      }
      b.x += b.vx; b.y += b.vy; b.life--;
      let consumed = false;
      for (const m of this.monsters) {
        if (deadMonsters.has(m)) continue;
        const dx = m.x - b.x, dy = m.y - b.y;
        const rr = m.r + 4;
        if (dx * dx + dy * dy < rr * rr) {
          consumed = true;
          m.hp -= this.stats.damage;
          this.events.push({ type: 'hitm', x: b.x, y: b.y });
          if (m.hp <= 0) { deadMonsters.add(m); this.killMonster(m); }
          break;
        }
      }
      if (!consumed && b.life > 0 && b.x < this.dist + WORLD_W + 60 && b.x > this.dist - 40) liveBullets.push(b);
    }
    this.bullets = liveBullets;
    if (deadMonsters.size) this.monsters = this.monsters.filter((m) => !deadMonsters.has(m));

    // Gems and pickups: an accelerating magnet pull inside magnetR, a
    // gentle drift a little beyond it, and a SWEPT collection test — the
    // distance between the item's path this tick and the orb's path this
    // tick — so an item that reaches the orb is always collected.
    const liveGems = [];
    const orbEndX = ox + this.speed;
    for (const g of this.gems) {
      const gx0 = g.x, gy0 = g.y;
      const dx = ox - g.x, dy = this.orbY - g.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      if (d < this.stats.magnetR) {
        g.pull = g.pull > 0 ? Math.min(16, g.pull + 1.6) : 5;
        const step = Math.min(g.pull, d);
        g.x += (dx / d) * step;
        g.y += (dy / d) * step;
      } else {
        g.pull = 0;
        if (d < 220) {
          // Gentle drift so gems earned in a fight actually reach the orb.
          g.x += (dx / d) * 3;
          g.y += (dy / d) * 3;
        }
      }
      const swept = segSegDist(gx0, gy0, g.x, g.y, ox, startOrbY, orbEndX, this.orbY);
      if (swept < COLLECT_R) {
        if (g.kind === 'heart') {
          const before = this.hearts;
          this.hearts = Math.min(this.stats.maxHearts, this.hearts + 1);
          this.events.push({ type: 'heart', x: g.x, y: g.y, healed: this.hearts - before });
        } else {
          this.gemsCollected++;
          this.xp += g.xp;
          const pts = this.addScore(g.kind === 'big' ? GEM_BIG_SCORE : GEM_SCORE, 'gems');
          this.events.push({ type: 'collect', x: g.x, y: g.y, points: pts, kind: g.kind });
        }
        continue;
      }
      if (g.x > this.dist - 70) liveGems.push(g);
    }
    this.gems = liveGems;

    // Monster contact.
    for (let i = this.monsters.length - 1; i >= 0; i--) {
      const m = this.monsters[i];
      const dx = m.x - ox, dy = m.y - this.orbY;
      const rr = m.r + ORB_HIT_R - 1;
      if (dx * dx + dy * dy < rr * rr) {
        this.monsters.splice(i, 1);
        this.hit('monster');
        if (this.finished) return;
      }
    }

    // Level-up.
    if (this.xp >= this.xpNeed) {
      this.xp -= this.xpNeed;
      this.level++;
      this.xpNeed = xpNeedFor(this.level);
      this.enterLevelup();
    }
  }

  result() {
    return {
      score: this.score,
      breakdown: { ...this.parts },
      kills: this.kills,
      gems: this.gemsCollected,
      level: this.level,
      maxCombo: this.maxCombo,
      distance: Math.floor(this.dist),
      durationTicks: this.tickCount,
      hearts: this.hearts,
      deathCause: this.deathCause,
      won: this.won,
      stageId: this.stageId,
      stars: this.stage ? starsFor(this.stage, this.score, this.won) : 0,
    };
  }

  // --- Run snapshots (checkpoints for cheap edge verification) ---
  // A snapshot captures every field that influences the future of the
  // run, so the server can resume the simulation mid-run and replay one
  // short segment instead of the whole log. Snapshots are taken at
  // play-state tick boundaries (never mid-level-up and never after the
  // run finished), so `state` is always 'play', `offers` is null and
  // `finished` is false — restore() relies on that and does not store
  // them. `events` are visual-only (they never change the simulation),
  // `stats` is recomputed from the grid and the garden bonuses, and the
  // cave is a pure function of the seed, so none of them are stored.
  // The object is built literally in a fixed key order and contains only
  // plain JSON values, so JSON.stringify is deterministic and the hash
  // below is stable across engines.
  snapshot() {
    return {
      tick: this.tickCount,
      hold: this.hold,
      orbY: this.orbY, vy: this.vy,
      wind: this.wind, windState: this.windState,
      surgeWarned: this.surgeWarned, surge2Warned: this.surge2Warned, surgeActive: this.surgeActive,
      dist: this.dist, speed: this.speed,
      score: this.score, parts: { ...this.parts },
      hearts: this.hearts, deathCause: this.deathCause,
      shield: this.shield, invincible: this.invincible,
      xp: this.xp, level: this.level, xpNeed: this.xpNeed,
      kills: this.kills, gemsCollected: this.gemsCollected,
      combo: this.combo, maxCombo: this.maxCombo, lastKillTick: this.lastKillTick,
      passedPillars: [...this.passedPillars].sort((a, b) => a - b),
      bossSpawned: this.bossSpawned,
      monsters: this.monsters.map((m) => ({ ...m })),
      bullets: this.bullets.map((b) => ({ ...b })),
      gems: this.gems.map((g) => ({ ...g })),
      fireCd: this.fireCd, nextSpawnTick: this.nextSpawnTick,
      grid: this.grid.slice(),
      bonusDamage: this.bonusDamage, bonusHoming: this.bonusHoming,
      rngState: this.rng.state,
    };
  }

  static fromSnapshot(seed, stage, snap) {
    const sim = new Simulation(seed, stage);
    sim.tickCount = snap.tick;
    sim.hold = snap.hold;
    sim.orbY = snap.orbY;
    sim.vy = snap.vy;
    sim.wind = snap.wind;
    sim.windState = snap.windState;
    sim.surgeWarned = snap.surgeWarned;
    sim.surge2Warned = snap.surge2Warned;
    sim.surgeActive = snap.surgeActive;
    sim.dist = snap.dist;
    sim.speed = snap.speed;
    sim.score = snap.score;
    sim.parts = { ...snap.parts };
    sim.hearts = snap.hearts;
    sim.deathCause = snap.deathCause;
    sim.shield = snap.shield;
    sim.invincible = snap.invincible;
    sim.xp = snap.xp;
    sim.level = snap.level;
    sim.xpNeed = snap.xpNeed;
    sim.kills = snap.kills;
    sim.gemsCollected = snap.gemsCollected;
    sim.combo = snap.combo;
    sim.maxCombo = snap.maxCombo;
    sim.lastKillTick = snap.lastKillTick;
    sim.passedPillars = new Set(snap.passedPillars);
    sim.bossSpawned = snap.bossSpawned;
    sim.monsters = snap.monsters.map((m) => ({ ...m }));
    sim.bullets = snap.bullets.map((b) => ({ ...b }));
    sim.gems = snap.gems.map((g) => ({ ...g }));
    sim.fireCd = snap.fireCd;
    sim.nextSpawnTick = snap.nextSpawnTick;
    sim.grid = snap.grid.slice();
    sim.bonusDamage = snap.bonusDamage;
    sim.bonusHoming = snap.bonusHoming;
    sim.stats = sim.computeStats();
    sim.rng.state = snap.rngState;
    return sim;
  }
}

// How often the client records a run checkpoint, in ticks (60 ticks =
// 1 second of play). 400 ticks keeps every verification segment short
// enough for a throttled edge isolate while keeping the submission small:
// a stage-12 win needs ~25–48 checkpoints of a few kilobytes each.
export const CHECKPOINT_TICKS = 400;

// Commitment hash of one snapshot. The snapshot is plain JSON in a fixed
// key order, so this hash is stable across engines; the server recomputes
// it to confirm the client is not silently editing a checkpoint's state
// (a hash alone proves nothing about truth — the segment replays do that
// — but it binds the submitted state to the submitted hash).
export function snapshotHash(snap) {
  return hashSeed(JSON.stringify(snap));
}

// Shared stepping loop used by both full replays and checkpoint segments.
// `endTick` bounds the run (Infinity = run to the finish). Each iteration
// either advances one tick or consumes one level-up input, so the bound
// below can never cut a legitimate replay short.
function replayFromSim(sim, sorted, endTick) {
  let ptr = 0;
  const span = Number.isFinite(endTick) ? Math.max(0, endTick - sim.tickCount) : MAX_TICKS;
  const maxSteps = span + sorted.length + 100;
  let steps = 0;
  while (!sim.finished && sim.tickCount < endTick && steps <= maxSteps) {
    steps++;
    if (sim.state === 'levelup') {
      if (ptr < sorted.length && sorted[ptr].tick <= sim.tickCount) {
        sim.step([sorted[ptr++]]);
      } else {
        break; // the log never resolves this level-up
      }
    } else {
      const due = [];
      while (ptr < sorted.length && sorted[ptr].tick <= sim.tickCount) due.push(sorted[ptr++]);
      sim.step(due);
    }
  }
  return ptr;
}

// Replay a recorded run exactly as the server does.
// Returns the result plus {invalid:true} when the log is impossible: bad
// grid placements, a level-up that is never resolved, or a run that does
// not end within the tick cap.
export function replayRun(seed, inputs, stage = null) {
  const sim = new Simulation(seed, stage);
  const sorted = inputs.slice().sort((a, b) => a.tick - b.tick);
  replayFromSim(sim, sorted, Infinity);
  const res = sim.result();
  res.invalid = sim.invalidInput || !sim.finished;
  return res;
}

// Replay ONE checkpoint segment: resume from `startSnap` (null = a fresh
// run from tick 0) and step until the sim reaches `endTick` or finishes.
// `inputs` are the segment's inputs (ticks in (startTick, endTick] — an
// input logged at the start tick belongs to this segment, because the
// snapshot was taken before it was applied).
// Returns { sim, reached, invalid }: `reached` is false when the log
// stops short of endTick without finishing (e.g. an unresolved level-up);
// `invalid` is true when an input was impossible. The caller compares
// the end state (snapshot hash for a middle segment, result() for the
// final segment) against the claim.
export function replaySegment(seed, inputs, stage, startSnap, endTick) {
  const sim = startSnap ? Simulation.fromSnapshot(seed, stage, startSnap) : new Simulation(seed, stage);
  const sorted = inputs.slice().sort((a, b) => a.tick - b.tick);
  replayFromSim(sim, sorted, endTick);
  return {
    sim,
    reached: !sim.finished && sim.tickCount >= endTick,
    invalid: sim.invalidInput,
  };
}
