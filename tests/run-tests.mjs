import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadWorker, loadDeploy, loadCore, runBot, runMediocreBot } from './harness.mjs';
import { STRINGS } from '../public/js/i18n.js';

const core = await loadCore();
const {
  Simulation, replayRun, replaySegment, snapshotHash, CHECKPOINT_TICKS, dailySeedFor, utcDateStr, RULES_VERSION, PHYS, windAt,
  canPlace, rotatedCells, rotatedFootprint, SHAPES, nextStageId, makeCave,
  STAGES, stageConfig, MONSTER_SCORE,
} = core;

const today = utcDateStr(new Date());
const dailySeed = dailySeedFor(today);

function stageRun(id, opts = {}) {
  const cfg = stageConfig(id);
  return { cfg, ...runBot(core, cfg.seed, { stage: cfg, suicide: false, ...opts }) };
}

test('core determinism: same seed + inputs replay to the identical result', () => {
  const { result, inputs } = runBot(core, 12345, { playTicks: 1500 });
  const a = replayRun(12345, inputs);
  const b = replayRun(12345, inputs);
  assert.deepEqual(a, b);
  assert.equal(a.invalid, false);
  assert.equal(a.score, result.score);
  assert.equal(a.kills, result.kills);
  assert.equal(a.durationTicks, result.durationTicks);
});

test('stage determinism: a stage run replays identically under its stage config', () => {
  const { cfg, result, inputs } = stageRun(3);
  const rep = replayRun(cfg.seed, inputs, cfg);
  assert.equal(rep.invalid, false);
  assert.equal(rep.score, result.score);
  assert.deepEqual(rep.breakdown, result.breakdown);
});

test('all 12 stage configs are valid: the strong bot wins every stage', () => {
  assert.equal(STAGES.length, 12);
  for (const s of STAGES) {
    const { result } = stageRun(s.id);
    assert.equal(result.won, true,
      'stage ' + s.id + ': bot did not win (score ' + result.score + ' vs target ' + s.targetScore +
      ', dist ' + result.distance + '/' + s.finishDist + ', hearts ' + result.hearts + ')');
    assert.ok(result.score >= s.targetScore, 'stage ' + s.id + ': score below target');
    assert.ok(result.durationTicks <= s.timeCapTicks, 'stage ' + s.id + ': finished after the time cap');
    assert.ok(result.stars >= 1, 'stage ' + s.id + ': a win must earn at least one star');
  }
});

test('stage 1 is finishable by the mediocre bot (a first-timer)', () => {
  const cfg = stageConfig(1);
  const { result } = runMediocreBot(core, cfg.seed, cfg);
  assert.equal(result.won, true,
    'mediocre bot failed stage 1 (score ' + result.score + ', dist ' + result.distance + ', hearts ' + result.hearts + ')');
});

test('mediocre bot (200ms reactions, noisy aim) survives at least ~20 seconds', () => {
  for (const seed of [dailySeed, 42, 2024]) {
    const { result } = runMediocreBot(core, seed);
    assert.ok(
      result.durationTicks >= 1200,
      'mediocre bot died after ' + result.durationTicks + ' ticks on seed ' + seed + ' — controls still too harsh',
    );
  }
});

test('first 10 seconds of stage 1 contain a kill and a collected gem', () => {
  const cfg = stageConfig(1);
  const { events } = runBot(core, cfg.seed, { stage: cfg, playTicks: 600 });
  assert.ok(events.some((e) => e.type === 'kill'), 'no kill event in the opening');
  assert.ok(events.some((e) => e.type === 'collect'), 'no gem collected in the opening');
});

test('score breakdown: the five buckets sum exactly to the total, in sim and replay', () => {
  const { cfg, result, inputs } = stageRun(5);
  const bd = result.breakdown;
  assert.equal(bd.kills + bd.gems + bd.lines + bd.distance + bd.near, result.score,
    'breakdown does not sum to the total: ' + JSON.stringify(bd) + ' vs ' + result.score);
  const rep = replayRun(cfg.seed, inputs, cfg);
  assert.equal(rep.invalid, false);
  assert.equal(rep.score, result.score);
  assert.deepEqual(rep.breakdown, bd, 'server replay breakdown differs from the client sim');
});

test('kill scoring is exactly the public table times Star times combo multiplier', () => {
  const sim = new Simulation(7);
  const brute = { type: 'brute', x: 500, y: 270, hp: 6, maxHp: 6, r: 23 };
  sim.killMonster(brute);
  assert.equal(sim.parts.kills, MONSTER_SCORE.brute, 'brute must pay its table value at ×1');
  const ev = sim.events.find((e) => e.type === 'kill');
  assert.equal(ev.base, 50);
  assert.equal(ev.mult, 1);
  assert.equal(ev.comboMult, 1);
  assert.equal(ev.points, 50);
  // Five Star (yellow) cells -> multiplier 1.25. A slime pays round(10 × 1.25) = 13.
  for (let i = 0; i < 5; i++) sim.grid[i] = 4;
  sim.refreshStats(false);
  assert.equal(sim.stats.scoreMult, 1.25);
  const before = sim.score;
  sim.killMonster({ type: 'slime', x: 500, y: 270, hp: 2, maxHp: 2, r: 15 });
  const ev2 = sim.events.filter((e) => e.type === 'kill').pop();
  assert.equal(ev2.base, 10);
  assert.equal(ev2.mult, 1.25);
  assert.equal(ev2.comboMult, 1);
  assert.equal(ev2.points, 13);
  assert.equal(sim.score - before, 13, 'second kill is still at combo ×1');
  // Three more rapid kills take the streak to 5, where the combo
  // multiplier becomes 1.25: round(10 × 1.25 star × 1.25 combo) = 16.
  for (let i = 0; i < 3; i++) {
    sim.killMonster({ type: 'slime', x: 500, y: 270, hp: 2, maxHp: 2, r: 15 });
  }
  const ev5 = sim.events.filter((e) => e.type === 'kill').pop();
  assert.equal(ev5.combo, 5);
  assert.equal(ev5.comboMult, 1.25);
  assert.equal(ev5.mult, 1.5625);
  assert.equal(ev5.points, 16);
});

test('a hit resets the kill combo to zero', () => {
  const sim = new Simulation(7);
  for (let i = 0; i < 3; i++) {
    sim.killMonster({ type: 'slime', x: 500, y: 270, hp: 2, maxHp: 2, r: 15 });
  }
  assert.equal(sim.combo, 3);
  sim.hit('monster');
  assert.equal(sim.combo, 0, 'combo must reset on a hit');
  assert.equal(sim.hearts, 2);
  sim.killMonster({ type: 'slime', x: 500, y: 270, hp: 2, maxHp: 2, r: 15 });
  const ev = sim.events.filter((e) => e.type === 'kill').pop();
  assert.equal(ev.combo, 1);
  assert.equal(ev.comboMult, 1);
  assert.equal(ev.points, 10);
});

// Replays a recorded input log through a fresh Simulation, collecting
// every event (the bots only return results, not event lists).
function replayEvents(seed, inputs, stage = null) {
  const sim = new Simulation(seed, stage);
  const sorted = inputs.slice().sort((a, b) => a.tick - b.tick);
  let ptr = 0, steps = 0;
  const events = [];
  while (!sim.finished && steps <= 200000) {
    steps++;
    if (sim.state === 'levelup') {
      if (ptr < sorted.length && sorted[ptr].tick <= sim.tickCount) sim.step([sorted[ptr++]]);
      else break;
    } else {
      const due = [];
      while (ptr < sorted.length && sorted[ptr].tick <= sim.tickCount) due.push(sorted[ptr++]);
      sim.step(due);
    }
    events.push(...sim.drainEvents());
  }
  return { result: sim.result(), events };
}

test('near-miss: threading close past a pillar pays +25 into its own bucket', () => {
  // The strong bot steers too cleanly to ever thread within 40 units, so
  // the search uses the mediocre bot: it never plans around pillars, which
  // is exactly how a real player threads one closely (42 of 60 seeds do).
  let found = null;
  for (let seed = 1; seed <= 60 && !found; seed++) {
    const run = runMediocreBot(core, seed);
    if (run.result.breakdown.near <= 0) continue;
    const replayed = replayEvents(seed, run.inputs);
    const near = replayed.events.filter((e) => e.type === 'nearmiss');
    if (near.length) found = { seed, run, near };
  }
  assert.ok(found, 'no bot run in 60 seeds ever threaded a pillar closely — near-miss is unreachable');
  for (const ev of found.near) assert.equal(ev.points, 25, 'every near-miss pays exactly 25');
  const total = found.near.reduce((a, e) => a + e.points, 0);
  assert.equal(found.run.result.breakdown.near, total, 'near bucket must equal the sum of near-miss events');
  assert.ok(found.run.result.breakdown.near > 0);
  const replayed = replayRun(found.seed, found.run.inputs);
  assert.equal(replayed.invalid, false);
  assert.equal(replayed.score, found.run.result.score);
  assert.equal(replayed.breakdown.near, total, 'server replay must apply the same near-miss points');
});

test('boss: one big brute guards the finish of stages 4, 8 and 12 — and no other stage', () => {
  for (const id of [4, 8, 12]) {
    const { result, events } = stageRun(id);
    assert.ok(events.some((e) => e.type === 'boss'), 'stage ' + id + ' never spawned its boss');
    assert.ok(result.won, 'stage ' + id + ': bot did not win');
  }
  const { events } = stageRun(3);
  assert.ok(!events.some((e) => e.type === 'boss'), 'stage 3 must not spawn a boss');
  // A boss kill pays its table value (200) at ×1, and always drops a heart.
  const cfg = stageConfig(4);
  const sim = new Simulation(cfg.seed, cfg);
  sim.dist = cfg.finishDist - 2201;
  sim.step([]);
  assert.equal(sim.bossSpawned, true);
  const boss = sim.monsters.find((m) => m.type === 'boss');
  assert.ok(boss, 'boss monster missing after spawn');
  assert.equal(boss.maxHp, 26);
  const before = sim.score;
  sim.killMonster(boss);
  const ev = sim.events.filter((e) => e.type === 'kill').pop();
  assert.equal(ev.base, 200);
  assert.equal(ev.points, 200);
  assert.equal(sim.score - before, 200);
  assert.ok(sim.gems.some((g) => g.kind === 'heart'), 'a boss must always drop a heart');
});

test('splitter bursts into two small slimes when killed', () => {
  const sim = new Simulation(11);
  const before = sim.monsters.length;
  sim.killMonster({ type: 'splitter', x: 600, y: 250, hp: 3, maxHp: 3, r: 17 });
  const minis = sim.monsters.slice(before);
  assert.equal(minis.length, 2);
  for (const m of minis) {
    assert.equal(m.type, 'slime');
    assert.equal(m.mini, true);
    assert.equal(m.hp, 1);
    assert.equal(m.r, 11);
  }
  assert.equal(sim.parts.kills, MONSTER_SCORE.splitter);
});

test('brutes drop heart pickups at the seeded rate, and a heart heals on pickup', () => {
  let dropSeed = null;
  for (let seed = 1; seed <= 120 && dropSeed === null; seed++) {
    const s = new Simulation(seed);
    s.killMonster({ type: 'brute', x: 500, y: 270, hp: 6, maxHp: 6, r: 23 });
    if (s.gems.some((g) => g.kind === 'heart')) dropSeed = seed;
  }
  assert.ok(dropSeed !== null, 'no seed in 1..120 dropped a heart from a brute');
  const sim = new Simulation(dropSeed);
  sim.nextSpawnTick = Number.MAX_SAFE_INTEGER;
  sim.hearts = 1;
  sim.orbY = sim.cave.centerAt(sim.orbX());
  sim.gems.push({ kind: 'heart', xp: 0, x: sim.orbX(), y: sim.orbY, phase: 0, pull: 0 });
  sim.step([]);
  assert.equal(sim.hearts, 2, 'heart pickup did not heal');
  const ev = sim.events.find((e) => e.type === 'heart');
  assert.ok(ev && ev.healed === 1);
});

test('seeker (homing) shots curve toward the nearest monster', () => {
  function probe(homing) {
    const sim = new Simulation(31);
    sim.nextSpawnTick = Number.MAX_SAFE_INTEGER;
    sim.bonusHoming = homing;
    sim.refreshStats(false);
    sim.orbY = sim.cave.centerAt(sim.orbX());
    const ox = sim.orbX();
    sim.monsters.push({ type: 'slime', hp: 99, maxHp: 99, r: 15, x: ox + 220, baseY: sim.orbY - 110, y: sim.orbY - 110, vx: 0, phase: 0 });
    sim.bullets.push({ x: ox + 30, y: sim.orbY, vx: 11.5, vy: 0, life: 46 });
    sim.fireCd = 9999; // keep auto-fire out of the probe
    for (let i = 0; i < 8; i++) sim.step([]);
    return sim.bullets[0];
  }
  const straight = probe(0);
  assert.ok(straight && Math.abs(straight.vy) < 0.001, 'without homing the bullet must fly straight');
  const curved = probe(3);
  assert.ok(curved && curved.vy < -1, 'homing bullet did not curve up toward the monster (vy=' + (curved && curved.vy) + ')');
});

test('grid: completing a row clears it and pays the bonus', () => {
  const sim = new Simulation(99);
  // Fill the top row except the first two cells with mixed colours.
  for (let x = 2; x < 6; x++) sim.grid[x] = (x % 4) + 1;
  sim.state = 'levelup';
  sim.offers = [{ shapeId: 0, color: 3, used: false }]; // horizontal domino, star colour
  const before = sim.score;
  sim.step([{ tick: 0, type: 'place', offer: 0, x: 0, y: 0, rot: 0 }]);
  assert.equal(sim.invalidInput, false);
  for (let x = 0; x < 6; x++) assert.equal(sim.grid[x], 0, 'row cell ' + x + ' not cleared');
  assert.ok(sim.score >= before + 250, 'clear bonus not paid: ' + before + ' -> ' + sim.score);
  const clearEv = sim.events.find((e) => e.type === 'clear');
  assert.ok(clearEv && clearEv.lines === 1);
});

test('gems: swept collection — a gem crossing the orb path is collected in one tick', () => {
  const sim = new Simulation(4242);
  sim.nextSpawnTick = Number.MAX_SAFE_INTEGER; // keep the probe free of monsters
  sim.orbY = sim.cave.centerAt(sim.orbX());
  const ox = sim.orbX();
  // The gem hovers 25 units from the orb's centre: outside the old sampled
  // point check (ORB_R + 10 = 23, measured before the gem moved), but its
  // path this tick passes within COLLECT_R of the orb's path.
  sim.gems.push({ kind: 'gem', xp: 1, x: ox, y: sim.orbY + 25, phase: 0, pull: 0 });
  sim.step([]);
  assert.equal(sim.gemsCollected, 1, 'gem that reached the orb was not collected');
  assert.equal(sim.gems.length, 0);
  const ev = sim.events.find((e) => e.type === 'collect');
  assert.ok(ev && ev.points > 0, 'collect event must carry points for the floating +N feedback');
});

test('gems: magnet reaches 90 units and the pull accelerates', () => {
  const sim = new Simulation(4242);
  sim.nextSpawnTick = Number.MAX_SAFE_INTEGER;
  sim.orbY = sim.cave.centerAt(sim.orbX());
  const ox = sim.orbX();
  sim.gems.push({ kind: 'gem', xp: 1, x: ox + 80, y: sim.orbY, phase: 0, pull: 0 });
  sim.step([]);
  assert.equal(sim.gems.length, 1, 'gem 80 units away must not teleport-collect');
  const step1 = (ox + 80) - sim.gems[0].x;
  assert.ok(step1 > 4.4 && step1 < 5.6, 'first magnet step should be ~5 units, got ' + step1);
  const x1 = sim.gems[0].x;
  sim.step([]);
  const step2 = x1 - sim.gems[0].x;
  assert.ok(step2 > step1 + 0.8, 'pull must accelerate: step1=' + step1 + ' step2=' + step2);
  assert.equal(sim.gemsCollected, 0);
});

// Places the final domino of a pre-filled top row and returns the clear
// event plus before/after snapshots, so tests can check the reward object
// against what the simulation actually applied.
function rowClearScenario(fillColor, dominoColor, tweak) {
  const sim = new Simulation(99);
  for (let x = 2; x < 6; x++) sim.grid[x] = fillColor + 1;
  sim.state = 'levelup';
  sim.offers = [{ shapeId: 0, color: dominoColor, used: false }];
  if (tweak) tweak(sim);
  const before = { score: sim.score, shield: sim.shield, hearts: sim.hearts, damage: sim.stats.damage, homing: sim.stats.homing };
  sim.step([{ tick: 0, type: 'place', offer: 0, x: 0, y: 0, rot: 0 }]);
  const ev = sim.events.find((e) => e.type === 'clear');
  assert.ok(ev && ev.reward, 'clear event must carry a reward object');
  return { sim, ev, before };
}

test('clear reward object states exactly what was applied (each colour family)', () => {
  { // Flame dominant: +1 shot power per line, score delta = reward points.
    const { sim, ev, before } = rowClearScenario(0, 0);
    assert.equal(ev.reward.bonusKind, 'damage');
    assert.equal(ev.reward.bonusAmount, 1);
    assert.equal(sim.stats.damage - before.damage, ev.reward.bonusAmount);
    assert.equal(sim.score - before.score, ev.reward.points);
  }
  { // Wave dominant: +1 shield per line.
    const { sim, ev, before } = rowClearScenario(1, 1);
    assert.equal(ev.reward.bonusKind, 'shield');
    assert.equal(sim.shield - before.shield, ev.reward.bonusAmount);
    assert.equal(sim.score - before.score, ev.reward.points);
  }
  { // Leaf dominant with a missing life: heals exactly the reported amount.
    const { sim, ev, before } = rowClearScenario(2, 2, (s) => { s.hearts = 1; });
    assert.equal(ev.reward.bonusKind, 'heal');
    assert.equal(ev.reward.bonusAmount, 1);
    assert.equal(sim.hearts - before.hearts, ev.reward.bonusAmount);
    assert.equal(sim.score - before.score, ev.reward.points);
  }
  { // Leaf dominant at full lives: the reward honestly reports zero healing.
    const { ev } = rowClearScenario(2, 2);
    assert.equal(ev.reward.bonusKind, 'heal');
    assert.equal(ev.reward.bonusAmount, 0);
  }
  { // Star dominant: bonus is extra points; total = points + bonusAmount.
    const { sim, ev, before } = rowClearScenario(3, 3);
    assert.equal(ev.reward.bonusKind, 'points');
    assert.ok(ev.reward.bonusAmount > 0);
    assert.equal(sim.score - before.score, ev.reward.points + ev.reward.bonusAmount);
  }
  { // Seeker dominant: +1 homing level per line, applied for real.
    const { sim, ev, before } = rowClearScenario(4, 4);
    assert.equal(ev.reward.bonusKind, 'homing');
    assert.equal(ev.reward.bonusAmount, 1);
    assert.equal(sim.stats.homing - before.homing, 1);
    assert.equal(sim.score - before.score, ev.reward.points);
  }
});

test('clear rewards in real bot runs carry the banner data and replay identically', () => {
  let found = null;
  for (let seed = 1; seed <= 60 && !found; seed++) {
    const run = runBot(core, seed, { playTicks: 3600 });
    const clears = run.events.filter((e) => e.type === 'clear');
    if (clears.length) found = { seed, run, clears };
  }
  assert.ok(found, 'no bot run in 60 seeds cleared a line');
  for (const ev of found.clears) {
    assert.ok(ev.reward && ev.reward.points > 0 && typeof ev.reward.bonusKind === 'string',
      'clear event is missing the reward data the banner prints');
  }
  // The worker validates with this same replay, so an identical score here
  // proves the server applied the identical rewards.
  const replayed = replayRun(found.seed, found.run.inputs);
  assert.equal(replayed.invalid, false);
  assert.equal(replayed.score, found.run.result.score);
});

test('grid: an impossible placement flags the run invalid', () => {
  const sim = new Simulation(99);
  sim.grid[0] = 1;
  sim.state = 'levelup';
  sim.offers = [{ shapeId: 3, color: 0, used: false }]; // 2x2 square over an occupied cell
  sim.step([{ tick: 0, type: 'place', offer: 0, x: 0, y: 0, rot: 0 }]);
  assert.equal(sim.invalidInput, true);
});

test('grid bonuses occur in real bot runs and replay applies them identically', () => {
  let found = null;
  for (let seed = 1; seed <= 60 && !found; seed++) {
    const run = runBot(core, seed, { playTicks: 3600 });
    if (run.events.some((e) => e.type === 'clear')) found = { seed, run };
  }
  assert.ok(found, 'no bot run in 60 seeds ever cleared a line — grid payoff is unreachable');
  const replayed = replayRun(found.seed, found.run.inputs);
  assert.equal(replayed.invalid, false);
  assert.equal(replayed.score, found.run.result.score);
});

test('rotation footprints are correct for every shape and every rotation', () => {
  const key = (cells) => cells.map(([x, y]) => x + ',' + y).sort().join(' ');
  for (let shapeId = 0; shapeId < SHAPES.length; shapeId++) {
    const base = rotatedCells(shapeId, 0);
    for (let rot = 0; rot < 4; rot++) {
      const cells = rotatedCells(shapeId, rot);
      assert.equal(cells.length, SHAPES[shapeId].length, 'shape ' + shapeId + ' rot ' + rot + ': cell count changed');
      assert.equal(new Set(cells.map(([x, y]) => x + ',' + y)).size, cells.length,
        'shape ' + shapeId + ' rot ' + rot + ': duplicate cells');
      assert.equal(Math.min(...cells.map((c) => c[0])), 0, 'shape ' + shapeId + ' rot ' + rot + ': not normalised in x');
      assert.equal(Math.min(...cells.map((c) => c[1])), 0, 'shape ' + shapeId + ' rot ' + rot + ': not normalised in y');
      // The preview footprint is exactly the rotated cells, offset.
      assert.deepEqual(rotatedFootprint(shapeId, rot, 3, 2), cells.map(([x, y]) => [x + 3, y + 2]));
    }
    assert.equal(key(rotatedCells(shapeId, 4)), key(base), 'shape ' + shapeId + ': four rotations must be the identity');
  }
  // The square looks the same from every side.
  for (let rot = 1; rot < 4; rot++) {
    assert.equal(key(rotatedCells(3, rot)), key(rotatedCells(3, 0)));
  }
});

test('v7 physics: heavier flight — stronger rise/fall, higher caps', () => {
  assert.deepEqual(
    { rise: PHYS.rise, fall: PHYS.fall, damp: PHYS.damp, vyMax: PHYS.vyMax, vyMin: PHYS.vyMin },
    { rise: -0.58, fall: 0.44, damp: 0.972, vyMax: 7.0, vyMin: -6.4 },
  );
  // Hold 12 ticks from rest: the orb must be rising hard (v6 reached
  // about -4.9 in that time; v7 reaches about -5.8).
  const up = new Simulation(7);
  up.nextSpawnTick = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < 12; i++) up.step([{ tick: up.tickCount, type: 'hold', down: true }]);
  assert.ok(up.vy <= -5.4, 'holding 12 ticks should reach vy <= -5.4, got ' + up.vy);
  // Release 12 ticks from rest: the orb must be falling hard.
  const down = new Simulation(7);
  down.nextSpawnTick = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < 12; i++) down.step([]);
  assert.ok(down.vy >= 4.0, 'releasing 12 ticks should reach vy >= 4.0, got ' + down.vy);
});

test('wind: deterministic gusts, alternating direction, small on stage 1, bounded by the stage cap', () => {
  assert.equal(windAt(0, 1), 0, 'the opening stretch is always calm');
  assert.equal(windAt(1000, 1), 0, 'band 0 never gusts');
  assert.equal(windAt(5000, 0), 0, 'zero wind cap means no wind anywhere');
  assert.equal(windAt(2000, 1), windAt(2000, 1), 'gusts must be deterministic');
  for (let d = 1400; d < 40000; d += 37) {
    const w = windAt(d, 1.1);
    assert.ok(Math.abs(w) <= 1.1 + 1e-9, 'gust exceeds the stage cap at dist ' + d + ': ' + w);
  }
  // Direction flips every band: band 1 (dist 1400..2800) pushes down,
  // band 2 (2800..4200) pushes up, band 3 down again, band 4 up again.
  // Sampled mid-gust, never at the ramp-zero band edges.
  assert.ok(windAt(1750, 1) > 0, 'band 1 must push down, got ' + windAt(1750, 1));
  assert.ok(windAt(3150, 1) < 0, 'band 2 must push up, got ' + windAt(3150, 1));
  assert.ok(windAt(4550, 1) > 0, 'band 3 must push down, got ' + windAt(4550, 1));
  assert.ok(windAt(5950, 1) < 0, 'band 4 must push up, got ' + windAt(5950, 1));
  assert.equal(stageConfig(1).wind, 0.05, 'stage 1 has only a whisper of wind for first-timers');
  assert.equal(stageConfig(12).wind, 0.36, 'the wind cap stays below the fall accel, so no gust can trap the orb');
  for (const s of STAGES) {
    assert.ok(s.wind < PHYS.fall, 'stage ' + s.id + ' wind (' + s.wind + ') must stay below the fall accel (' + PHYS.fall + ')');
  }
  // The sim's wind matches the pure function at its own distance, and a
  // gust crossing fires exactly one wind event per transition. Sampled at
  // mid-gust (band start + 350), never at the ramp-zero band edges.
  const cfg = stageConfig(6);
  const sim = new Simulation(cfg.seed, cfg);
  sim.nextSpawnTick = Number.MAX_SAFE_INTEGER;
  let sawGust = false, windEvents = 0;
  for (let d = 1750; d < 14000; d += 700) {
    sim.dist = d;
    sim.step([]);
    assert.equal(sim.wind, windAt(sim.dist, cfg.wind), 'sim wind disagrees with windAt at dist ' + sim.dist);
    if (Math.abs(sim.wind) > 0.15) sawGust = true;
  }
  const evs = sim.events.filter((e) => e.type === 'wind');
  assert.ok(sawGust, 'stage 6 should gust somewhere in 1400..14000');
  assert.ok(evs.length >= 1, 'entering a gust must emit a wind event');
  for (const e of evs) assert.ok(e.dir === 'up' || e.dir === 'down');
});

test('next stage: the result card advances after a win, never after a loss or stage 12', () => {
  assert.equal(nextStageId(3, true), 4);
  assert.equal(nextStageId(1, true), 2);
  assert.equal(nextStageId(11, true), 12);
  assert.equal(nextStageId(12, true), null, 'there is no stage 13');
  assert.equal(nextStageId(5, false), null, 'a loss must not offer the next stage');
  assert.equal(nextStageId(12, false), null);
  // The button and its wiring exist in the client.
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.ok(html.includes('id="btn-result-next"'), 'index.html is missing the next-stage button');
  assert.ok(ui.includes('btn-result-next'), 'ui.js never wires the next-stage button');
  assert.ok(ui.includes('nextStageId'), 'ui.js must use the shared next-stage rule');
});

test('stages are longer: finish distances and time caps scaled ~40% from v6', () => {
  assert.equal(stageConfig(1).finishDist, 8505);
  assert.equal(stageConfig(12).finishDist, 52920);
  assert.equal(stageConfig(1).timeCapTicks, 5103);
  assert.equal(stageConfig(12).timeCapTicks, 19278);
  for (const s of STAGES) {
    assert.ok(s.finishDist >= 8000, 'stage ' + s.id + ' is shorter than the v7 minimum');
    assert.ok(s.timeCapTicks >= 5000, 'stage ' + s.id + ' time cap did not scale');
  }
});

test('surges: two warnings per stage run, at 30% and 75% of the stage, with denser pillars', () => {
  const cfg = stageConfig(6);
  assert.equal(cfg.surgeX0, Math.floor(cfg.finishDist * 0.30));
  assert.equal(cfg.surgeX1 - cfg.surgeX0, 1200);
  assert.equal(cfg.surge2X0, Math.floor(cfg.finishDist * 0.75));
  assert.equal(cfg.surge2X1 - cfg.surge2X0, 1200);
  assert.equal(cfg.surgePillarChance, Math.min(0.6, cfg.pillarChance * 2));
  const { result, events, inputs } = stageRun(6);
  const surges = events.filter((e) => e.type === 'surge');
  assert.equal(surges.length, 2, 'a stage run must warn about each surge exactly once, got ' + surges.length);
  assert.equal(surges[0].which, 1, 'the first surge event must be the 30% one');
  assert.equal(surges[1].which, 2, 'the second surge event must be the 75% one');
  assert.ok(surges[0].x >= cfg.surgeX0 - 100, 'first surge fired before its window: ' + surges[0].x);
  assert.ok(surges[1].x >= cfg.surge2X0 - 100, 'second surge fired before its window: ' + surges[1].x);
  assert.ok(result.won, 'stage 6 bot run must still win through both surges');
  // Pillar density really does double inside both windows: count pillars in
  // the surge stretches against the same-length stretches right before them,
  // summed over all 12 stages so one seed cannot flip the result.
  let surgePillars = 0, calmPillars = 0;
  for (const s of STAGES) {
    const c = stageConfig(s.id);
    const cave = makeCave(c.seed, {
      halfBase: c.caveHalf, pillarChance: c.pillarChance,
      surgeX0: c.surgeX0, surgeX1: c.surgeX1,
      surge2X0: c.surge2X0, surge2X1: c.surge2X1,
      surgePillarChance: c.surgePillarChance,
    });
    const seg = (x) => Math.floor(x / cave.SEG);
    for (let x = c.surgeX0; x < c.surgeX1; x += cave.SEG) if (cave.pillarAt(seg(x))) surgePillars++;
    for (let x = c.surgeX0 - 1200; x < c.surgeX0; x += cave.SEG) if (cave.pillarAt(seg(x))) calmPillars++;
    for (let x = c.surge2X0; x < c.surge2X1; x += cave.SEG) if (cave.pillarAt(seg(x))) surgePillars++;
    for (let x = c.surge2X0 - 1200; x < c.surge2X0; x += cave.SEG) if (cave.pillarAt(seg(x))) calmPillars++;
  }
  assert.ok(surgePillars > calmPillars,
    'surge stretches should hold more pillars than the calm stretches: ' + surgePillars + ' vs ' + calmPillars);
  // The surge run replays identically on the server.
  const rep = replayRun(cfg.seed, inputs, cfg);
  assert.equal(rep.invalid, false);
  assert.equal(rep.score, result.score);
  assert.deepEqual(rep.breakdown, result.breakdown);
});

test('stage determinism with wind and surge: stage 9 replays identically', () => {
  const { cfg, result, inputs } = stageRun(9);
  const rep = replayRun(cfg.seed, inputs, cfg);
  assert.equal(rep.invalid, false);
  assert.equal(rep.score, result.score);
  assert.equal(rep.kills, result.kills);
  assert.deepEqual(rep.breakdown, result.breakdown);
  assert.ok(result.won, 'stage 9 bot run must win');
});

test('no client UI references the removed challenge mode', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.ok(!/daily/i.test(html), 'index.html still references the removed mode');
  assert.ok(!/daily/i.test(ui), 'ui.js still references the removed mode');
});

test('death leaves zero hearts: a run that never holds ends lost with hearts 0', () => {
  // The HUD fix relies on this: the sim reports 0 hearts at death, so the
  // final HUD render after the run ends shows no heart next to the
  // "you died" card (a stale pre-death render used to leave one ♥ behind).
  const cfg = stageConfig(1);
  const sim = new Simulation(cfg.seed, cfg);
  let guard = 0;
  while (!sim.finished && guard++ < 200000) sim.step([]);
  assert.equal(sim.finished, true, 'the no-hold run must end');
  const r = sim.result();
  assert.equal(r.won, false);
  assert.equal(r.hearts, 0);
});

test('death screen: the retry button is labelled as replaying this stage, in both languages', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.ok(/id="btn-result-retry"[^>]*data-i18n="retryStage"/.test(html), 'retry button must use the retryStage label');
  assert.ok(STRINGS.fa.retryStage && STRINGS.fa.retryStage !== STRINGS.fa.restart, 'fa retryStage label must exist and differ from restart');
  assert.ok(STRINGS.en.retryStage && STRINGS.en.retryStage !== STRINGS.en.restart, 'en retryStage label must exist and differ from restart');
  assert.ok(/\$\('btn-result-retry'\)\.addEventListener\('click', \(\) => startRun\(currentRun\.stageId\)\)/.test(ui), 'retry must restart the stage the player died on');
});

test('death reports its cause: the fatal hit source lands in result().deathCause', () => {
  const cfg = stageConfig(1);
  const sim = new Simulation(cfg.seed, cfg);
  let guard = 0;
  const hurts = [];
  while (!sim.finished && guard++ < 200000) {
    sim.step([]);
    for (const ev of sim.drainEvents()) if (ev.type === 'hurt') hurts.push(ev);
  }
  assert.equal(sim.finished, true, 'the no-hold run must end');
  const r = sim.result();
  assert.equal(r.won, false);
  assert.equal(r.hearts, 0);
  assert.ok(hurts.length > 0, 'the run must have taken hits');
  assert.ok(['cave', 'pillar', 'monster'].includes(r.deathCause), 'deathCause must name the fatal hit source');
  assert.equal(r.deathCause, hurts[hurts.length - 1].source, 'deathCause must be the fatal hit, not an earlier one');
});

test('timeout reports its cause: a run cut short by the time cap ends lost with deathCause time', () => {
  const cfg = stageConfig(1);
  // 30 ticks is long before the first spawn (tick 95) and before the orb
  // can reach the floor, so the only way this run ends is the time cap.
  const sim = new Simulation(cfg.seed, { ...cfg, timeCapTicks: 30 });
  let guard = 0;
  while (!sim.finished && guard++ < 1000) sim.step([]);
  assert.equal(sim.finished, true, 'the short-cap run must end');
  const r = sim.result();
  assert.equal(r.won, false);
  assert.equal(r.deathCause, 'time');
});

test('death screen says the player died and names the cause, in both languages', () => {
  assert.equal(STRINGS.fa.stageFailed, 'مردی!');
  assert.equal(STRINGS.en.stageFailed, 'You died!');
  assert.ok(STRINGS.fa.deathCave && STRINGS.en.deathCave, 'cave cause must exist in both languages');
  assert.ok(STRINGS.fa.deathPillar && STRINGS.en.deathPillar, 'pillar cause must exist in both languages');
  assert.ok(STRINGS.fa.deathMonster && STRINGS.en.deathMonster, 'monster cause must exist in both languages');
  assert.ok(STRINGS.fa.timeUp && STRINGS.en.timeUp, 'time-up title must exist in both languages');
  assert.ok(STRINGS.fa.notEnoughScore && STRINGS.en.notEnoughScore, 'not-enough-score title must exist in both languages');
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.ok(/result\.deathCause === 'time'/.test(ui), 'time-out must show its own title');
  assert.ok(/result\.deathCause === 'gate'/.test(ui), 'gate loss must show its own title');
  assert.ok(/deathCave/.test(ui) && /deathPillar/.test(ui) && /deathMonster/.test(ui), 'hit deaths must show the cause line');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(/id="result-cause"/.test(html), 'result box must have a cause line element');
});

test('health reports the dev memory store truthfully', async () => {
  const w = loadWorker();
  const r = await w.call('GET', '/api/health');
  assert.equal(r.body.ok, true);
  assert.equal(r.body.store, 'memory');
  assert.equal(r.body.ai, false);
  assert.equal(r.body.rulesVersion, RULES_VERSION);
});

async function submit(w, payload) {
  return w.call('POST', '/api/score', payload);
}

test('worker accepts an honest stage run and it lands on the stage board', async () => {
  const w = loadWorker();
  const { cfg, result, inputs, checkpoints } = stageRun(2);
  const res = await submit(w, {
    mode: 'stage', stage: 2, seed: cfg.seed, inputs, checkpoints, claimedScore: result.score,
    playerId: 'p-bot-one', playerName: 'Bot One', nonce: 'nonce-stage-1',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.verified, true);
  assert.equal(res.body.score, result.score);
  assert.equal(res.body.rank, 1);
  assert.equal(res.body.won, true);
  const lb = await w.call('GET', '/api/leaderboard?scope=stage&stage=2&playerId=p-bot-one');
  assert.equal(lb.body.entries.length, 1);
  assert.equal(lb.body.entries[0].score, result.score);
  assert.equal(lb.body.mine.rank, 1);
});

test('total board sums each player’s best score per stage', async () => {
  const w = loadWorker();
  const a1 = stageRun(1);
  const a2 = stageRun(2);
  const r1 = await submit(w, {
    mode: 'stage', stage: 1, seed: a1.cfg.seed, inputs: a1.inputs, checkpoints: a1.checkpoints, claimedScore: a1.result.score,
    playerId: 'p-multi', playerName: 'Multi', nonce: 'nonce-total-1',
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  const r2 = await submit(w, {
    mode: 'stage', stage: 2, seed: a2.cfg.seed, inputs: a2.inputs, checkpoints: a2.checkpoints, claimedScore: a2.result.score,
    playerId: 'p-multi', playerName: 'Multi', nonce: 'nonce-total-2',
  });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  const b1 = stageRun(1);
  const r3 = await submit(w, {
    mode: 'stage', stage: 1, seed: b1.cfg.seed, inputs: b1.inputs, checkpoints: b1.checkpoints, claimedScore: b1.result.score,
    playerId: 'p-single', playerName: 'Single', nonce: 'nonce-total-3',
  });
  assert.equal(r3.status, 200, JSON.stringify(r3.body));
  const lb = await w.call('GET', '/api/leaderboard?scope=total&playerId=p-single');
  assert.equal(lb.body.entries.length, 2);
  const multi = lb.body.entries.find((e) => e.playerId === 'p-multi');
  assert.equal(multi.score, a1.result.score + a2.result.score, 'total must be the sum of per-stage bests');
  assert.equal(multi.stages, 2);
  assert.equal(lb.body.entries[0].playerId, 'p-multi', 'the two-stage player must lead the total board');
  assert.equal(lb.body.mine.rank, 2);
  assert.equal(lb.body.mine.best, b1.result.score);
});

test('total board is precomputed on submission: best-per-player delta, stages counted', async () => {
  const w = loadWorker();
  const weakCfg = stageConfig(1);
  const weak = runBot(core, weakCfg.seed, { stage: weakCfg, playTicks: 60 }); // dives almost immediately
  const strong = stageRun(1);
  const s2 = stageRun(2);
  assert.ok(strong.result.score > weak.result.score, 'bot sanity: full run should outscore a dive');
  // Weak run first: the player has a stage-1 score, one stage counted.
  const r1 = await submit(w, {
    mode: 'stage', stage: 1, seed: weakCfg.seed, inputs: weak.inputs, checkpoints: weak.checkpoints, claimedScore: weak.result.score,
    playerId: 'p-delta', playerName: 'Delta', nonce: 'nonce-delta-1',
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  let lb = await w.call('GET', '/api/leaderboard?scope=total&playerId=p-delta');
  assert.equal(lb.body.entries.length, 1);
  assert.equal(lb.body.entries[0].score, weak.result.score);
  assert.equal(lb.body.entries[0].stages, 1);
  // Strong run on the same stage: the total grows by the improvement only.
  const r2 = await submit(w, {
    mode: 'stage', stage: 1, seed: strong.cfg.seed, inputs: strong.inputs, checkpoints: strong.checkpoints, claimedScore: strong.result.score,
    playerId: 'p-delta', playerName: 'Delta', nonce: 'nonce-delta-2',
  });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  lb = await w.call('GET', '/api/leaderboard?scope=total&playerId=p-delta');
  assert.equal(lb.body.entries[0].score, strong.result.score, 'total must use the best run, not the sum of both runs');
  assert.equal(lb.body.entries[0].stages, 1);
  // A stage-2 run adds its score and a second stage.
  const r3 = await submit(w, {
    mode: 'stage', stage: 2, seed: s2.cfg.seed, inputs: s2.inputs, checkpoints: s2.checkpoints, claimedScore: s2.result.score,
    playerId: 'p-delta', playerName: 'Delta', nonce: 'nonce-delta-3',
  });
  assert.equal(r3.status, 200, JSON.stringify(r3.body));
  lb = await w.call('GET', '/api/leaderboard?scope=total&playerId=p-delta');
  assert.equal(lb.body.entries[0].score, strong.result.score + s2.result.score);
  assert.equal(lb.body.entries[0].stages, 2);
  // Re-submitting the weak run changes nothing: no improvement, stage already counted.
  const r4 = await submit(w, {
    mode: 'stage', stage: 1, seed: weakCfg.seed, inputs: weak.inputs, checkpoints: weak.checkpoints, claimedScore: weak.result.score,
    playerId: 'p-delta', playerName: 'Delta', nonce: 'nonce-delta-4',
  });
  assert.equal(r4.status, 200, JSON.stringify(r4.body));
  lb = await w.call('GET', '/api/leaderboard?scope=total&playerId=p-delta');
  assert.equal(lb.body.entries[0].score, strong.result.score + s2.result.score, 'a worse re-run must not move the total');
  assert.equal(lb.body.entries[0].stages, 2);
});

test('stage board is ordered best-first', async () => {
  const w = loadWorker();
  const strong = stageRun(4);
  const weakCfg = stageConfig(4);
  const weak = runBot(core, weakCfg.seed, { stage: weakCfg, playTicks: 60 }); // dives almost immediately
  assert.ok(strong.result.score > weak.result.score, 'bot sanity: full run should outscore a dive');
  const r1 = await submit(w, {
    mode: 'stage', stage: 4, seed: weakCfg.seed, inputs: weak.inputs, checkpoints: weak.checkpoints, claimedScore: weak.result.score,
    playerId: 'p-weak', playerName: 'Weak', nonce: 'nonce-weak-1',
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  const r2 = await submit(w, {
    mode: 'stage', stage: 4, seed: strong.cfg.seed, inputs: strong.inputs, checkpoints: strong.checkpoints, claimedScore: strong.result.score,
    playerId: 'p-strong', playerName: 'Strong', nonce: 'nonce-strong-1',
  });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.rank, 1);
  const lb = await w.call('GET', '/api/leaderboard?scope=stage&stage=4&playerId=p-weak');
  assert.equal(lb.body.entries.length, 2);
  assert.equal(lb.body.entries[0].playerId, 'p-strong');
  assert.equal(lb.body.entries[1].playerId, 'p-weak');
  assert.equal(lb.body.mine.rank, 2);
});

test('worker rejects a tampered score', async () => {
  const w = loadWorker();
  const { cfg, result, inputs, checkpoints } = stageRun(1);
  const res = await submit(w, {
    mode: 'stage', stage: 1, seed: cfg.seed, inputs, checkpoints, claimedScore: result.score + 100,
    playerId: 'p-cheat', playerName: 'Cheat', nonce: 'nonce-tamper-1',
  });
  assert.equal(res.status, 422);
  assert.equal(res.body.error, 'score-mismatch');
});

test('worker rejects a run whose log is impossible (grid move mid-flight)', async () => {
  const w = loadWorker();
  const cfg = stageConfig(1);
  const res = await submit(w, {
    mode: 'stage', stage: 1, seed: cfg.seed,
    inputs: [{ tick: 0, type: 'place', offer: 0, x: 0, y: 0, rot: 0 }],
    claimedScore: 0, playerId: 'p-cheat2', playerName: 'Cheat2', nonce: 'nonce-invalid-1',
  });
  assert.equal(res.status, 422);
  assert.equal(res.body.error, 'run-invalid');
});

test('worker rejects a replayed nonce', async () => {
  const w = loadWorker();
  const { cfg, result, inputs, checkpoints } = stageRun(1);
  const payload = {
    mode: 'stage', stage: 1, seed: cfg.seed, inputs, checkpoints, claimedScore: result.score,
    playerId: 'p-replay', playerName: 'Replay', nonce: 'nonce-replay-1',
  };
  const first = await submit(w, payload);
  assert.equal(first.status, 200);
  const second = await submit(w, payload);
  assert.equal(second.status, 409);
  assert.equal(second.body.error, 'replay-detected');
});

test('worker rejects malformed submissions and unknown routes', async () => {
  const w = loadWorker();
  const cfg = stageConfig(1);
  const badOrder = await submit(w, {
    mode: 'stage', stage: 1, seed: cfg.seed,
    inputs: [{ tick: 10, type: 'hold', down: true }, { tick: 5, type: 'hold', down: false }],
    claimedScore: 0, playerId: 'p-bad', playerName: 'Bad', nonce: 'nonce-order-1',
  });
  assert.equal(badOrder.status, 400);
  assert.equal(badOrder.body.error, 'bad-input-order');
  const badSeed = await submit(w, {
    mode: 'stage', stage: 1, seed: 42, inputs: [], claimedScore: 0,
    playerId: 'p-bad', playerName: 'Bad', nonce: 'nonce-seed-1',
  });
  assert.equal(badSeed.status, 400);
  assert.equal(badSeed.body.error, 'seed-mismatch');
  const badMode = await submit(w, {
    mode: 'endless', seed: cfg.seed, inputs: [], claimedScore: 0,
    playerId: 'p-bad', playerName: 'Bad', nonce: 'nonce-mode-1',
  });
  assert.equal(badMode.status, 400);
  assert.equal(badMode.body.error, 'bad-mode');
  const nf = await w.call('GET', '/api/nope');
  assert.equal(nf.status, 404);
});

test('briefing falls back to a curated message without any AI configured', async () => {
  const w = loadWorker();
  const r = await w.call('POST', '/api/briefing', { date: today });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.ok(typeof r.body.briefing === 'string' && r.body.briefing.length > 5);
  assert.equal(r.body.source, 'fallback');
});

test('shape rotation + placement helpers behave', () => {
  const grid = new Array(36).fill(0);
  assert.equal(canPlace(grid, 3, 0, 4, 4), true);  // 2x2 square fits in the corner
  assert.equal(canPlace(grid, 3, 0, 5, 5), false); // hangs off the edge
  assert.equal(canPlace(grid, 7, 1, 0, 0), true);  // vertical bar 4
  assert.equal(rotatedCells(0, 1).length, 2);
});

// --- Checkpoint verification (defect A) --------------------------------------
// The client records a snapshot every CHECKPOINT_TICKS ticks; the worker
// verifies a few short segments instead of replaying the whole log, because
// a full replay of a long run exceeds the edge isolate's per-request budget
// (live probe: ~1200 ticks completed, ~2500 ticks returned 500).

test('checkpoints: snapshots resume the run to the identical result', () => {
  const { cfg, result, inputs, checkpoints } = stageRun(1);
  assert.ok(checkpoints.length > 0, 'a stage-1 win must record checkpoints');
  assert.ok(checkpoints[0].tick <= 2 * CHECKPOINT_TICKS, 'first checkpoint within two intervals');
  for (let i = 1; i < checkpoints.length; i++) {
    const gap = checkpoints[i].tick - checkpoints[i - 1].tick;
    assert.ok(gap === CHECKPOINT_TICKS || gap === 2 * CHECKPOINT_TICKS, 'checkpoint gap must be one or two intervals, got ' + gap);
  }
  // Resume from a middle checkpoint: the replay must land exactly on the
  // next checkpoint (same tick, same state hash).
  const mid = Math.floor(checkpoints.length / 2);
  const segInputs = inputs.filter((inp) => inp.tick >= checkpoints[mid].tick && inp.tick <= checkpoints[mid + 1].tick);
  const r = replaySegment(cfg.seed, segInputs, cfg, checkpoints[mid].state, checkpoints[mid + 1].tick);
  assert.equal(r.invalid, false);
  assert.equal(r.reached, true);
  assert.equal(snapshotHash(r.sim.snapshot()), checkpoints[mid + 1].hash);
  // Resume from the last checkpoint and finish: same score as the full run.
  const last = checkpoints[checkpoints.length - 1];
  const tailInputs = inputs.filter((inp) => inp.tick >= last.tick);
  const tail = replaySegment(cfg.seed, tailInputs, cfg, last.state, Infinity);
  assert.equal(tail.sim.finished, true);
  assert.equal(tail.sim.result().score, result.score);
});

test('checkpoints: editing one number in a snapshot changes its hash', () => {
  const { checkpoints } = stageRun(1);
  const snap = checkpoints[0].state;
  const edited = { ...snap, score: snap.score + 1 };
  assert.notEqual(snapshotHash(edited), checkpoints[0].hash);
  const editedGrid = { ...snap, grid: snap.grid.slice() };
  editedGrid.grid[0] = (editedGrid.grid[0] + 1) % 6;
  assert.notEqual(snapshotHash(editedGrid), checkpoints[0].hash);
});

test('worker accepts a stage-12 win through checkpoints (the longest run)', async () => {
  const w = loadWorker();
  const { cfg, result, inputs, checkpoints } = stageRun(12);
  assert.ok(inputs.length > 1000, 'stage 12 must be long enough to need checkpoints, got ' + inputs.length);
  assert.ok(checkpoints.length > 0, 'stage 12 must record checkpoints');
  const res = await submit(w, {
    mode: 'stage', stage: 12, seed: cfg.seed, inputs, checkpoints, claimedScore: result.score,
    playerId: 'p-long', playerName: 'Long', nonce: 'nonce-long-1',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.verified, true);
  assert.equal(res.body.score, result.score);
});

test('worker rejects a forged checkpoint, even with its hash recomputed', async () => {
  const w = loadWorker();
  const { cfg, result, inputs, checkpoints } = stageRun(1);
  // Forge the LAST checkpoint: raise its score and recompute the hash, so
  // the hash check passes — but the segment replayed from the checkpoint
  // before it lands on the honest state, not the forged one.
  const forged = checkpoints.map((cp) => ({ tick: cp.tick, state: cp.state, hash: cp.hash }));
  const last = forged[forged.length - 1];
  last.state = { ...last.state, score: last.state.score + 500 };
  last.hash = snapshotHash(last.state);
  const res = await submit(w, {
    mode: 'stage', stage: 1, seed: cfg.seed, inputs, checkpoints: forged, claimedScore: result.score,
    playerId: 'p-forge', playerName: 'Forge', nonce: 'nonce-forge-1',
  });
  assert.equal(res.status, 422);
  assert.equal(res.body.error, 'checkpoint-mismatch');
});

test('worker rejects a forged FIRST checkpoint', async () => {
  const w = loadWorker();
  const { cfg, result, inputs, checkpoints } = stageRun(1);
  // Forge the first checkpoint (extra hearts) with a recomputed hash: the
  // first segment, replayed from a fresh run, cannot land on it.
  const forged = checkpoints.map((cp) => ({ tick: cp.tick, state: cp.state, hash: cp.hash }));
  forged[0].state = { ...forged[0].state, hearts: 99 };
  forged[0].hash = snapshotHash(forged[0].state);
  const res = await submit(w, {
    mode: 'stage', stage: 1, seed: cfg.seed, inputs, checkpoints: forged, claimedScore: result.score,
    playerId: 'p-forge0', playerName: 'Forge0', nonce: 'nonce-forge0-1',
  });
  assert.equal(res.status, 422);
  assert.equal(res.body.error, 'checkpoint-mismatch');
});

test('worker rejects a checkpoint list with an impossible gap', async () => {
  const w = loadWorker();
  const { cfg, result, inputs, checkpoints } = stageRun(1);
  // Drop two checkpoints in a row to force a 1200 gap no honest client
  // can produce (an honest gap is 400, or 800 across one level-up).
  const gapped = checkpoints.filter((_, i) => i % 4 !== 1 && i % 4 !== 2);
  assert.ok(gapped.some((cp, i) => i > 0 && cp.tick - gapped[i - 1].tick > 2 * CHECKPOINT_TICKS), 'the test must actually create a >800 gap');
  const res = await submit(w, {
    mode: 'stage', stage: 1, seed: cfg.seed, inputs, checkpoints: gapped, claimedScore: result.score,
    playerId: 'p-gap', playerName: 'Gap', nonce: 'nonce-gap-1',
  });
  assert.equal(res.status, 422);
  assert.equal(res.body.error, 'bad-checkpoint');
});

test('worker refuses a long run with no checkpoints (413, send checkpoints)', async () => {
  const w = loadWorker();
  const { cfg, result, inputs } = stageRun(1);
  assert.ok(inputs.length > 1000, 'stage 1 must exceed the legacy cap, got ' + inputs.length);
  const res = await submit(w, {
    mode: 'stage', stage: 1, seed: cfg.seed, inputs, claimedScore: result.score,
    playerId: 'p-legacy', playerName: 'Legacy', nonce: 'nonce-legacy-1',
  });
  assert.equal(res.status, 413);
  assert.equal(res.body.error, 'replay-too-large');
});

// --- Power Garden (defects C and D) ------------------------------------------

test('garden: every dealt offer fits somewhere on the current garden', () => {
  const sim = new Simulation(777, stageConfig(1));
  // A hostile garden: only a 2x3 block is free, so most shapes fit in
  // just a few spots — the deal must still always be placeable.
  sim.grid.fill(1);
  for (let y = 0; y < 3; y++) for (let x = 0; x < 2; x++) sim.grid[y * 6 + x] = 0;
  for (let i = 0; i < 200; i++) {
    const offer = sim.genOffer();
    assert.ok(sim.offerFitsAnywhere(offer.shapeId), 'dealt shape ' + offer.shapeId + ' must fit somewhere');
  }
  // A nearly-full garden (two adjacent cells free) can only take the domino.
  sim.grid.fill(1);
  sim.grid[0] = 0; sim.grid[1] = 0;
  for (let i = 0; i < 20; i++) {
    assert.equal(sim.genOffer().shapeId, 0, 'on a nearly-full garden the deal must be the domino');
  }
  // A completely full garden fits nothing at all: the deal is still the
  // domino (the smallest piece), and the +30 discard stays the way out.
  sim.grid.fill(1);
  assert.equal(sim.genOffer().shapeId, 0);
  assert.equal(sim.offerFitsAnywhere(0), false);
});

test('garden: a level-up in real bot runs almost never ends with nothing placed', () => {
  // Count, per level-up, how many of the three offers were placed vs
  // discarded (the input log marks each with a 'resume' terminator).
  // Before the fix, level-ups with 3/1/0/0 placements were common; now an
  // offer that fits nowhere is never dealt, so a 0-placement level-up
  // should only happen on a genuinely full garden.
  let levelups = 0, zeroPlacement = 0, placed = 0, discarded = 0;
  for (const stageId of [1, 6, 12]) {
    const { inputs } = stageRun(stageId);
    let cur = { place: 0, discard: 0 };
    for (const inp of inputs) {
      if (inp.type === 'place') { cur.place++; placed++; }
      else if (inp.type === 'discard') { cur.discard++; discarded++; }
      else if (inp.type === 'resume') {
        levelups++;
        if (cur.place === 0) zeroPlacement++;
        cur = { place: 0, discard: 0 };
      }
    }
  }
  assert.ok(levelups > 0, 'the runs must contain level-ups');
  assert.equal(zeroPlacement, 0, 'no level-up may end with nothing placed');
  assert.ok(placed > discarded, 'most offers must be placed, not discarded (placed ' + placed + ', discarded ' + discarded + ')');
});

test('garden overlay: offers stay inside the visible area after a placement', () => {
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  // `safe center` falls back to flex-start on overflow, so overflowing
  // content is never pushed above the scroll origin (that hid the offers).
  assert.ok(/justify-content:\s*safe center/.test(css), 'overlay must use safe centering');
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  // After a placement or a discard the offers row is scrolled back into view.
  assert.ok(/scrollIntoView/.test(ui), 'offers must be scrolled back into view after placement');
  // The overlay is one persistent element: opening a level-up must reset
  // its scroll position, or the offers row opens scrolled above the fold
  // with the stale scrollTop of the previous level-up.
  assert.ok(/levelup-box'\)\.scrollTop = 0/.test(ui), 'opening a level-up must reset the overlay scroll');
});

test('score acknowledgement survives a dropped 200: retry once, then confirm on the board', () => {
  const ui = readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  // onRunFinish no longer trusts a single submit: it goes through the
  // confirm helper (the edge sometimes drops the 200 after the write
  // landed, so a failed first attempt must not mean "saved locally").
  assert.ok(ui.includes('submitScoreConfirmed(payload, result.score, run.stageId)'),
    'onRunFinish must confirm the submission instead of trusting one submit');
  assert.ok(!/const r = await api\.submitScore\(payload\);/.test(ui),
    'onRunFinish must not submit bare anymore');
  // Retry once with the SAME payload (same nonce) after a short delay.
  assert.ok((ui.match(/await api\.submitScore\(payload\)/g) || []).length >= 2,
    'the helper must submit twice (first attempt + one retry)');
  assert.ok(/setTimeout\(resolve, 1500\)/.test(ui), 'retry must wait ~1.5 s');
  // A 409 on the retry means the first write landed: it counts as saved.
  assert.ok(/second\.error === 'replay-detected'/.test(ui),
    'a replay-detected retry must count as verified');
  // Last resort: one stage-board read; the score counts as saved when the
  // player's best on that stage equals the submitted score.
  assert.ok(/api\.leaderboard\('stage', state\.playerId, stageId\)/.test(ui),
    'confirm step must read the stage board for this player');
  assert.ok(/board\.mine\.best === score/.test(ui),
    'confirm step must compare the board best with the submitted score');
  // Giving up still shows the local-save message, as before.
  assert.ok(ui.includes("verifyEl.textContent = tr('savedLocal')"),
    'unconfirmed submissions must still show the local-save message');
});

// --- Favicon + edge caching (defect E, edge optimization) --------------------

test('deploy bundle serves the favicon and caches versioned assets immutably', async () => {
  const d = loadDeploy();
  const ico = await d.call('GET', '/favicon.ico');
  assert.equal(ico.status, 200, 'the legacy /favicon.ico probe must not 404');
  assert.match(ico.headers.get('content-type'), /svg/);
  const svg = await d.call('GET', '/favicon.svg');
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get('content-type'), /svg/);
  const html = await d.call('GET', '/');
  assert.equal(html.status, 200);
  assert.ok(html.text.includes('<link rel="icon"'), 'the page must link its icon');
  const v = html.text.match(/styles\.css\?v=([a-f0-9]{8})/);
  assert.ok(v, 'the page must reference versioned assets');
  assert.ok(html.text.includes('js/ui.js?v='), 'the page must reference versioned scripts');
  const cssV = await d.call('GET', '/styles.css?v=' + v[1]);
  assert.equal(cssV.status, 200);
  assert.match(cssV.headers.get('cache-control'), /max-age=31536000/);
  assert.match(cssV.headers.get('cache-control'), /immutable/);
  const css = await d.call('GET', '/styles.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('cache-control'), /max-age=300/);
  assert.ok(!css.headers.get('cache-control').includes('immutable'), 'unversioned assets must stay short-lived');
  assert.match(html.headers.get('cache-control'), /max-age=300/);
  // API JSON is never cached anywhere.
  const health = await d.call('GET', '/api/health');
  assert.equal(health.headers.get('cache-control'), 'no-store');
  const nf = await d.call('GET', '/nope');
  assert.equal(nf.status, 404);
});

// --- Durable leaderboard (defect B) ------------------------------------------
// A real wr-kv server on localhost, so the test exercises the exact REST
// contract the Arvan worker uses (GET/PUT /kv/:key, Bearer token).

test('rest store: a score survives a worker restart', async () => {
  const port = 18777;
  const token = 'test-token-' + Date.now();
  const dataDir = mkdtempSync(join(tmpdir(), 'wr-kv-test-'));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server/wr-kv/index.mjs', import.meta.url))], {
    env: { ...process.env, WR_KV_TOKEN: token, WR_KV_PORT: String(port), WR_KV_DATA: dataDir },
    stdio: 'ignore',
  });
  try {
    let up = false;
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch('http://127.0.0.1:' + port + '/health');
        if (r.ok) { up = true; break; }
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(up, 'wr-kv must come up on localhost');
    const env = { STORE_URL: 'http://127.0.0.1:' + port, STORE_TOKEN: token };
    const w1 = loadWorker(env);
    const { cfg, result, inputs, checkpoints } = stageRun(1);
    const res = await submit(w1, {
      mode: 'stage', stage: 1, seed: cfg.seed, inputs, checkpoints, claimedScore: result.score,
      playerId: 'p-persist', playerName: 'Persist', nonce: 'nonce-persist-1',
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    // A fresh worker (a new isolate with an empty in-memory store) reads
    // the same leaderboard back from the KV service.
    const w2 = loadWorker(env);
    const lb = await w2.call('GET', '/api/leaderboard?scope=stage&stage=1&playerId=p-persist');
    assert.equal(lb.body.entries.length, 1);
    assert.equal(lb.body.entries[0].score, result.score);
    assert.equal(lb.body.mine.rank, 1);
    const health = await w2.call('GET', '/api/health');
    assert.equal(health.body.store, 'rest');
  } finally {
    child.kill();
  }
});

// --- Precomputed total board (total-leaderboard 500 fix) ---------------------
// The total board used to read all twelve stage lists in parallel, which
// trips the isolate's per-request budget live (500) while a single stage
// read works. The board is now precomputed on submission; these tests
// prove the read path with a counting KV server implementing the same
// REST contract as wr-kv (GET/PUT /kv/:key, { value } bodies).

function countingKvServer() {
  const data = new Map();
  let gets = 0;
  const server = http.createServer((req, res) => {
    const m = req.url.match(/^\/kv\/(.+)$/);
    if (!m) { res.writeHead(404); res.end(); return; }
    const key = decodeURIComponent(m[1]);
    if (req.method === 'GET') {
      gets++;
      if (!data.has(key)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ value: data.get(key) }));
    } else if (req.method === 'PUT') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        data.set(key, JSON.parse(body).value);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    } else { res.writeHead(405); res.end(); }
  });
  return { server, data, gets: () => gets, resetGets: () => { gets = 0; } };
}

async function startCountingKv() {
  const kv = countingKvServer();
  await new Promise((resolve) => kv.server.listen(0, '127.0.0.1', resolve));
  const port = kv.server.address().port;
  return { ...kv, url: 'http://127.0.0.1:' + port };
}

test('total board reads exactly one store key when the precomputed board exists', async () => {
  const kv = await startCountingKv();
  try {
    kv.data.set('scores:total', [
      { playerId: 'p-cached', name: 'Cached', score: 999, stages: 3, createdAt: 1000 },
      { playerId: 'p-second', name: 'Second', score: 500, stages: 1, createdAt: 2000 },
    ]);
    // No stage keys at all: if the worker fell back to the stage lists,
    // the board would come back empty and the read count would be 13.
    const w = loadWorker({ STORE_URL: kv.url, STORE_TOKEN: 't' });
    kv.resetGets();
    const lb = await w.call('GET', '/api/leaderboard?scope=total');
    assert.equal(lb.status, 200, JSON.stringify(lb.body));
    assert.equal(lb.body.entries.length, 2);
    assert.equal(lb.body.entries[0].playerId, 'p-cached');
    assert.equal(lb.body.entries[0].score, 999);
    assert.equal(lb.body.entries[0].stages, 3);
    assert.equal(kv.gets(), 1, 'total board must cost exactly one store GET');
  } finally {
    kv.server.close();
  }
});

test('total board falls back to the stage lists when the precomputed key is missing', async () => {
  const kv = await startCountingKv();
  try {
    // Two stage lists, no scores:total key.
    const e = (playerId, name, score, createdAt) => ({
      id: 's-x-' + playerId, playerId, name, scope: 'stage', stage: 1, score, won: true, stars: 3,
      kills: 0, gems: 0, level: 1, distance: 0, durationTicks: 1, inputsHash: 1, createdAt,
    });
    kv.data.set('scores:stage:1', [e('p-a', 'A', 100, 1000), e('p-b', 'B', 50, 1000)]);
    kv.data.set('scores:stage:2', [{ ...e('p-a', 'A', 70, 2000), stage: 2 }]);
    const w = loadWorker({ STORE_URL: kv.url, STORE_TOKEN: 't' });
    kv.resetGets();
    const lb = await w.call('GET', '/api/leaderboard?scope=total');
    assert.equal(lb.status, 200, JSON.stringify(lb.body));
    assert.equal(lb.body.entries.length, 2);
    const a = lb.body.entries.find((x) => x.playerId === 'p-a');
    assert.equal(a.score, 170, 'fallback must still sum per-stage bests');
    assert.equal(a.stages, 2);
    const b = lb.body.entries.find((x) => x.playerId === 'p-b');
    assert.equal(b.score, 50);
    assert.equal(b.stages, 1);
    assert.equal(kv.gets(), 13, 'fallback reads the total key once plus all twelve stage lists');
  } finally {
    kv.server.close();
  }
});

// --- Single-round-trip submit (score 500 fix) -------------------------------
// The old submit path did four sequential store fetches (nonce GET, stage
// GET, stage PUT, nonce PUT — five with the total refresh). At ~2.7 s per
// fetch from the edge it blew the isolate's ~3 s per-request budget: a
// valid 101 KB checkpoint payload 500'd live in 3.33 s. Persistence is
// now one POST /submit to wr-kv (nonce consume + stage append + total
// refresh, server-side). These tests run the worker against a REAL wr-kv
// spawned on localhost, with a counting fetch wrapper so the request
// count is measured, not assumed.

async function startRealWrKv(port) {
  const token = 'test-token-' + port + '-' + Date.now();
  const dataDir = mkdtempSync(join(tmpdir(), 'wr-kv-submit-'));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server/wr-kv/index.mjs', import.meta.url))], {
    env: { ...process.env, WR_KV_TOKEN: token, WR_KV_PORT: String(port), WR_KV_DATA: dataDir },
    stdio: 'ignore',
  });
  try {
    let up = false;
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch('http://127.0.0.1:' + port + '/health');
        if (r.ok) { up = true; break; }
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(up, 'wr-kv must come up on localhost');
    return { child, url: 'http://127.0.0.1:' + port, token, stop: () => child.kill() };
  } catch (e) {
    child.kill();
    throw e;
  }
}

// Counts only requests aimed at the store URL; everything else passes
// through to the real fetch untouched.
function countingFetchFor(storeUrl) {
  let count = 0;
  const counted = (...args) => {
    const u = String(typeof args[0] === 'string' ? args[0] : args[0].url);
    if (u.startsWith(storeUrl)) count++;
    return fetch(...args);
  };
  return { fetch: counted, count: () => count, reset: () => { count = 0; } };
}

test('rest submit costs exactly one store request', async () => {
  const kv = await startRealWrKv(18778);
  try {
    const env = { STORE_URL: kv.url, STORE_TOKEN: kv.token };
    const counter = countingFetchFor(kv.url);
    const w = loadWorker(env, counter.fetch);
    const { cfg, result, inputs, checkpoints } = stageRun(1);
    counter.reset();
    const res = await submit(w, {
      mode: 'stage', stage: 1, seed: cfg.seed, inputs, checkpoints, claimedScore: result.score,
      playerId: 'p-one-shot', playerName: 'OneShot', nonce: 'nonce-one-shot-1',
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.rank, 1);
    assert.equal(counter.count(), 1, 'a REST submit must cost exactly one store request, got ' + counter.count());
    // And the data is really there: a fresh worker reads the stage and
    // total boards back from the store.
    const w2 = loadWorker(env);
    const lb = await w2.call('GET', '/api/leaderboard?scope=stage&stage=1&playerId=p-one-shot');
    assert.equal(lb.body.entries.length, 1);
    assert.equal(lb.body.entries[0].score, result.score);
    assert.equal(lb.body.mine.rank, 1);
    const total = await w2.call('GET', '/api/leaderboard?scope=total&playerId=p-one-shot');
    assert.equal(total.body.entries.length, 1);
    assert.equal(total.body.entries[0].score, result.score);
    assert.equal(total.body.entries[0].stages, 1);
  } finally {
    kv.stop();
  }
});

test('rest submit rejects a replayed nonce and writes nothing', async () => {
  const kv = await startRealWrKv(18779);
  try {
    const env = { STORE_URL: kv.url, STORE_TOKEN: kv.token };
    const w = loadWorker(env);
    const { cfg, result, inputs, checkpoints } = stageRun(1);
    const payload = {
      mode: 'stage', stage: 1, seed: cfg.seed, inputs, checkpoints, claimedScore: result.score,
      playerId: 'p-replay-rest', playerName: 'ReplayRest', nonce: 'nonce-replay-rest-1',
    };
    const first = await submit(w, payload);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const second = await submit(w, payload);
    assert.equal(second.status, 409);
    assert.equal(second.body.error, 'replay-detected');
    const w2 = loadWorker(env);
    const lb = await w2.call('GET', '/api/leaderboard?scope=stage&stage=1');
    assert.equal(lb.body.entries.length, 1, 'the replay must not have written a second entry');
    const total = await w2.call('GET', '/api/leaderboard?scope=total');
    assert.equal(total.body.entries.length, 1);
    assert.equal(total.body.entries[0].score, result.score);
  } finally {
    kv.stop();
  }
});

test('rest submit keeps the total board correct across stages', async () => {
  const kv = await startRealWrKv(18780);
  try {
    const env = { STORE_URL: kv.url, STORE_TOKEN: kv.token };
    const w = loadWorker(env);
    const weakCfg = stageConfig(1);
    const weak = runBot(core, weakCfg.seed, { stage: weakCfg, playTicks: 60 }); // dives almost immediately
    const strong = stageRun(1);
    const s2 = stageRun(2);
    assert.ok(strong.result.score > weak.result.score, 'bot sanity: full run should outscore a dive');
    const r1 = await submit(w, {
      mode: 'stage', stage: 1, seed: weakCfg.seed, inputs: weak.inputs, checkpoints: weak.checkpoints, claimedScore: weak.result.score,
      playerId: 'p-rest-delta', playerName: 'RestDelta', nonce: 'nonce-rest-delta-1',
    });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    const r2 = await submit(w, {
      mode: 'stage', stage: 1, seed: strong.cfg.seed, inputs: strong.inputs, checkpoints: strong.checkpoints, claimedScore: strong.result.score,
      playerId: 'p-rest-delta', playerName: 'RestDelta', nonce: 'nonce-rest-delta-2',
    });
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    const r3 = await submit(w, {
      mode: 'stage', stage: 2, seed: s2.cfg.seed, inputs: s2.inputs, checkpoints: s2.checkpoints, claimedScore: s2.result.score,
      playerId: 'p-rest-delta', playerName: 'RestDelta', nonce: 'nonce-rest-delta-3',
    });
    assert.equal(r3.status, 200, JSON.stringify(r3.body));
    let lb = await w.call('GET', '/api/leaderboard?scope=total&playerId=p-rest-delta');
    assert.equal(lb.body.entries.length, 1);
    assert.equal(lb.body.entries[0].score, strong.result.score + s2.result.score, 'total must be the sum of per-stage bests');
    assert.equal(lb.body.entries[0].stages, 2);
    // A worse re-run on stage 1 must not move the total.
    const r4 = await submit(w, {
      mode: 'stage', stage: 1, seed: weakCfg.seed, inputs: weak.inputs, checkpoints: weak.checkpoints, claimedScore: weak.result.score,
      playerId: 'p-rest-delta', playerName: 'RestDelta', nonce: 'nonce-rest-delta-4',
    });
    assert.equal(r4.status, 200, JSON.stringify(r4.body));
    lb = await w.call('GET', '/api/leaderboard?scope=total&playerId=p-rest-delta');
    assert.equal(lb.body.entries[0].score, strong.result.score + s2.result.score, 'a worse re-run must not move the total');
    assert.equal(lb.body.entries[0].stages, 2);
  } finally {
    kv.stop();
  }
});
