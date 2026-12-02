// WAVE RIDER — canvas renderer + fixed-tick driver.
// The simulation (core.js) is the only source of gameplay truth. This module
// feeds it inputs at exactly 60 ticks/sec (decoupled from rAF), records the
// input log for server validation, and draws everything with code: parallax
// crystal cave, a glowing firefly orb, blob monsters, gems and particles.
// All rendering randomness is visual-only; it never touches the simulation's
// PRNG, so replays stay exact.
import { Simulation, WORLD_W, WORLD_H, ORB_X, ORB_R, makeCave, canPlace, CHECKPOINT_TICKS, snapshotHash } from './core.js';

const STEP_MS = 1000 / 60;

// Visual-only hash (background crystals, stars). Not gameplay.
function vhash(n) {
  let x = Math.imul(n ^ 0x9e3779b9, 2654435761) >>> 0;
  x = Math.imul(x ^ (x >>> 15), 2246822519);
  x ^= x >>> 13;
  return ((x >>> 0) % 10000) / 10000;
}

export class Game {
  constructor(canvas, hooks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.hooks = hooks; // {onEvent(evt), onFinish(result, inputs), onLevelup()}
    this.sim = null;
    this.cave = null;
    this.inputs = [];
    this.checkpoints = []; // run snapshots for cheap edge verification (see core.js)
    this.lastCheckpointTick = -1;
    this.desiredHold = false;
    this.controlMode = 'hold'; // 'hold' | 'follow' (orb eases toward pointer Y)
    this.pointerWorldY = null;
    this.paused = false;
    this.destroyed = false;
    this.reduceMotion = false;
    this.finished = false;
    this.acc = 0;
    this.lastTs = 0;
    this.raf = null;
    this.particles = [];
    this.texts = [];
    this.trail = [];
    this.shake = 0;
    this.passedPillars = new Set();
    this.prevOrbY = 270;
    this.levelupNotified = false;

    this.fitCanvas();
    this.onResize = () => this.fitCanvas();
    window.addEventListener('resize', this.onResize);

    this.onPointerDown = (e) => {
      e.preventDefault();
      if (this.controlMode === 'follow') this.trackPointer(e);
      else this.desiredHold = true;
    };
    this.onPointerMove = (e) => { if (this.controlMode === 'follow') this.trackPointer(e); };
    this.onPointerUp = () => { this.desiredHold = false; };
    canvas.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    this.onKeyDown = (e) => {
      if (e.code === 'Space') { e.preventDefault(); this.desiredHold = true; }
    };
    this.onKeyUp = (e) => { if (e.code === 'Space') this.desiredHold = false; };
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
  }

  // Pointer-follow mode: remember where the pointer is, in world units.
  // Only the resulting hold changes ever enter the input log, so replays
  // stay exact — the pointer position itself is never recorded.
  trackPointer(e) {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.height) return;
    this.pointerWorldY = ((e.clientY - rect.top) / rect.height) * WORLD_H;
  }

  fitCanvas() {
    // The canvas element fills its container (the game screen is the whole
    // viewport); back it at devicePixelRatio and stretch the fixed logical
    // world (960x540) to fill — no letterbox on any screen shape.
    const w = this.canvas.clientWidth || WORLD_W;
    const h = this.canvas.clientHeight || WORLD_H;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.scaleX = this.canvas.width / WORLD_W;
    this.scaleY = this.canvas.height / WORLD_H;
  }

  start(seed, stage = null) {
    this.sim = new Simulation(seed, stage);
    // The renderer builds the same cave as the sim — including both surge
    // windows — so the pillars it draws are exactly the pillars the sim hits.
    this.cave = makeCave(seed, stage ? {
      halfBase: stage.caveHalf, pillarChance: stage.pillarChance,
      surgeX0: stage.surgeX0, surgeX1: stage.surgeX1,
      surge2X0: stage.surge2X0, surge2X1: stage.surge2X1,
      surgePillarChance: stage.surgePillarChance,
    } : undefined);
    this.inputs = [];
    this.checkpoints = [];
    this.lastCheckpointTick = -1;
    this.desiredHold = false;
    this.pointerWorldY = null;
    this.particles = [];
    this.texts = [];
    this.trail = [];
    this.passedPillars = new Set();
    this.levelupNotified = false;
    this.finished = false;
    this.paused = false;
    this.acc = 0;
    this.lastTs = performance.now();
    if (this.raf) cancelAnimationFrame(this.raf);
    const loop = (ts) => {
      if (this.destroyed) return;
      this.frame(ts);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  destroy() {
    this.destroyed = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    window.removeEventListener('resize', this.onResize);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
  }

  setPaused(v) { this.paused = v; if (!v) this.lastTs = performance.now(); }

  // Level-up inputs come from the DOM overlay in ui.js. They are logged with
  // the frozen tick and applied immediately; the world stays paused.
  levelupInput(inp) {
    if (!this.sim || this.sim.state !== 'levelup' || this.sim.finished) return false;
    // Pre-validate with the same pure helpers the sim uses, so a mis-tap is
    // simply ignored instead of entering the log (the sim would flag it).
    if (inp.type === 'place') {
      const offer = this.sim.offers && this.sim.offers[inp.offer];
      if (!offer || offer.used || !canPlace(this.sim.grid, offer.shapeId, inp.rot, inp.x, inp.y)) return false;
    }
    if (inp.type === 'discard') {
      const offer = this.sim.offers && this.sim.offers[inp.offer];
      if (!offer || offer.used) return false;
    }
    const entry = { tick: this.sim.tickCount, ...inp };
    this.inputs.push(entry);
    this.sim.step([entry]);
    for (const ev of this.sim.drainEvents()) this.handleEvent(ev);
    return true;
  }

  frame(ts) {
    const sim = this.sim;
    if (!sim) return;
    let dt = ts - this.lastTs;
    this.lastTs = ts;
    if (dt > 250) dt = 250;
    if (!this.paused && !this.finished) {
      this.acc += dt;
      let guard = 0;
      while (this.acc >= STEP_MS && guard++ < 8) {
        this.acc -= STEP_MS;
        this.stepOnce();
        if (this.finished || sim.state === 'levelup') { this.acc = 0; break; }
      }
    }
    const alpha = Math.max(0, Math.min(1, this.acc / STEP_MS));
    this.render(alpha, ts);
  }

  stepOnce() {
    const sim = this.sim;
    this.prevOrbY = sim.orbY;
    // Pointer-follow: hold exactly when the pointer sits above the orb
    // (with a small dead zone so it hovers calmly instead of jittering).
    let wantHold = this.desiredHold;
    if (this.controlMode === 'follow' && this.pointerWorldY !== null) {
      wantHold = this.pointerWorldY < sim.orbY - 8;
    }
    const tickInputs = [];
    if (wantHold !== sim.hold) {
      const inp = { tick: sim.tickCount, type: 'hold', down: wantHold };
      this.inputs.push(inp);
      tickInputs.push(inp);
    }
    sim.step(tickInputs);
    for (const ev of sim.drainEvents()) this.handleEvent(ev);
    // Run checkpoint: a snapshot every CHECKPOINT_TICKS ticks, taken only
    // in play state after the run is still alive — never mid-level-up and
    // never after the finish — so the server can resume the simulation
    // from here and replay one short segment instead of the whole log.
    // A tick is hit exactly once (tickCount advances by 1 per step), and
    // the last-tick guard covers any step that does not advance it.
    if (!sim.finished && sim.state === 'play' && sim.tickCount % CHECKPOINT_TICKS === 0 &&
        sim.tickCount !== this.lastCheckpointTick) {
      this.lastCheckpointTick = sim.tickCount;
      const snap = sim.snapshot();
      this.checkpoints.push({ tick: sim.tickCount, state: snap, hash: snapshotHash(snap) });
    }
    if (sim.state === 'levelup' && !this.levelupNotified) {
      this.levelupNotified = true;
      if (this.hooks.onLevelup) this.hooks.onLevelup();
    }
    if (sim.state === 'play') this.levelupNotified = false;
    if (sim.finished && !this.finished) {
      this.finished = true;
      if (this.hooks.onFinish) this.hooks.onFinish(sim.result(), this.inputs);
    }
  }

  handleEvent(ev) {
    const sim = this.sim;
    if (this.hooks.onEvent) this.hooks.onEvent(ev);
    if (ev.x === undefined) return;
    const sx = ev.x - sim.dist;
    switch (ev.type) {
      case 'kill': {
        this.burst(sx, ev.y, MONSTER_COLORS[ev.monster] || '#7dffb0', ev.monster === 'brute' ? 22 : 13);
        // The floater states the whole scoring story: the monster's fixed
        // base points, and — only when the Star multiplier is above ×1 —
        // base × multiplier = final. Nothing hidden, nothing else added.
        if (ev.mult > 1.001) {
          const multStr = ev.mult.toFixed(2).replace(/0$/, '');
          this.addText(sx, ev.y - 22, ev.base + ' ×' + multStr + ' = ' + ev.points, '#ffe066');
        } else {
          this.addText(sx, ev.y - 22, '+' + ev.points, '#ffe066');
        }
        if (ev.combo >= 3) this.addText(sx, ev.y - 46, 'x' + ev.combo, '#4be1c3');
        break;
      }
      case 'nearmiss':
        this.addText(sx, ev.y - 30, '+' + ev.points + ' NEAR MISS!', '#ffd76a');
        this.sparkle(sx, ev.y, '#ffd76a', 8);
        break;
      case 'boss':
        this.shake = this.reduceMotion ? 0 : 14;
        this.addText(ORB_X + 260, 90, 'BOSS!', '#ff5c5c');
        this.burst(sx, ev.y, '#ff5c5c', 18);
        break;
      case 'surge':
        this.shake = this.reduceMotion ? 0 : 9;
        this.addText(ORB_X + 260, 90, 'SURGE!', '#ff9d5c');
        this.burst(sx, ev.y, '#ff9d5c', 14);
        break;
      case 'heart':
        this.sparkle(sx, ev.y, '#ff7a93', 10);
        if (ev.healed > 0) this.addText(ORB_X, sim.orbY - ORB_R - 12, '+1 ♥', '#ff7a93');
        break;
      case 'collect':
        // Unmissable feedback: a sparkle burst plus the points floating up
        // from the orb itself, so it is always obvious a gem landed.
        this.sparkle(sx, ev.y, ev.kind === 'big' ? '#ffd76a' : '#5ff2c8', ev.kind === 'big' ? 9 : 6);
        this.addText(ORB_X, sim.orbY - ORB_R - 12, '+' + ev.points, ev.kind === 'big' ? '#ffd76a' : '#5ff2c8');
        break;
      case 'hurt':
        this.shake = this.reduceMotion ? 0 : 11;
        this.burst(sx, ev.y, '#ff7a93', 16);
        break;
      case 'block':
        this.burst(sx, ev.y, '#7ac7ff', 10);
        break;
      case 'hitm':
        this.sparkle(sx, ev.y, '#aef3ff');
        break;
      case 'gameover':
        this.shake = this.reduceMotion ? 0 : 14;
        this.burst(ORB_X, sim.orbY, '#ffd76a', 30);
        break;
    }
  }

  burst(x, y, color, n) {
    if (this.reduceMotion) n = Math.ceil(n / 3);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 0.6 + Math.random() * 3.2;
      this.particles.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 0.5, life: 26 + Math.random() * 18, max: 44, color, size: 1.6 + Math.random() * 2.4 });
    }
  }

  sparkle(x, y, color, n = 4) {
    for (let i = 0; i < n; i++) {
      this.particles.push({ x: x + (Math.random() - 0.5) * 10, y: y + (Math.random() - 0.5) * 10, vx: (Math.random() - 0.5) * 0.8, vy: -0.6 - Math.random() * 0.8, life: 16 + Math.random() * 10, max: 26, color, size: 1.4 + Math.random() * 1.6 });
    }
  }

  addText(x, y, text, color) {
    this.texts.push({ x, y, text, color, life: 46 });
  }

  // ---- Rendering ----
  render(alpha, ts) {
    const ctx = this.ctx, sim = this.sim, cave = this.cave;
    if (!sim || !cave) return;
    const dist = sim.dist;
    ctx.setTransform(this.scaleX, 0, 0, this.scaleY, 0, 0);

    const sky = ctx.createLinearGradient(0, 0, 0, WORLD_H);
    sky.addColorStop(0, '#0a0618');
    sky.addColorStop(0.55, '#150b31');
    sky.addColorStop(1, '#0d1b2e');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, WORLD_W, WORLD_H);

    // Stars (hashed per column, gentle twinkle).
    ctx.fillStyle = '#cfe8ff';
    for (let i = 0; i < 46; i++) {
      const col = Math.floor((dist * 0.25) / 90) + i;
      const sx = i * 90 - ((dist * 0.25) % 90) + vhash(col * 3 + 1) * 60;
      const sy = vhash(col * 7 + 2) * WORLD_H;
      ctx.globalAlpha = 0.25 + 0.35 * Math.abs(Math.sin(ts / 900 + col));
      ctx.fillRect(sx, sy, 2, 2);
    }
    ctx.globalAlpha = 1;

    // Far crystal silhouettes (parallax 0.45).
    ctx.fillStyle = '#1d1440';
    const offFar = dist * 0.45;
    for (let sx = -80; sx < WORLD_W + 80; sx += 80) {
      const col = Math.floor((offFar + sx) / 80);
      const h = 60 + vhash(col * 13 + 5) * 150;
      const bx = sx - (offFar % 80);
      ctx.beginPath();
      ctx.moveTo(bx, WORLD_H);
      ctx.lineTo(bx + 26, WORLD_H - h);
      ctx.lineTo(bx + 52, WORLD_H);
      ctx.closePath();
      ctx.fill();
    }

    ctx.save();
    if (this.shake > 0.3) {
      ctx.translate((Math.random() - 0.5) * this.shake, (Math.random() - 0.5) * this.shake);
      this.shake *= 0.88;
    }

    this.drawCaveSide(dist, true);
    this.drawCaveSide(dist, false);

    // Crystal pillars.
    const segLo = Math.floor(dist / cave.SEG) - 1;
    const segHi = Math.floor((dist + WORLD_W) / cave.SEG) + 1;
    for (let s = segLo; s <= segHi; s++) {
      const p = cave.pillarAt(s);
      if (!p) continue;
      const sx = p.x0 - dist;
      const midx = p.x0 + p.w / 2;
      const c = cave.ceilAt(midx), f = cave.floorAt(midx);
      const gap = f - c;
      const y0 = p.side === 'top' ? c : f - gap * p.frac;
      const y1 = p.side === 'top' ? c + gap * p.frac : f;
      const grad = ctx.createLinearGradient(sx, 0, sx + p.w, 0);
      grad.addColorStop(0, '#3b2a6e');
      grad.addColorStop(0.5, '#5a43a8');
      grad.addColorStop(1, '#2c1e55');
      ctx.fillStyle = grad;
      ctx.beginPath();
      if (p.side === 'top') {
        ctx.moveTo(sx, y0 - 6);
        ctx.lineTo(sx + p.w, y0 - 6);
        ctx.lineTo(sx + p.w / 2, y1 + 14);
      } else {
        ctx.moveTo(sx, y0 + 6);
        ctx.lineTo(sx + p.w, y0 + 6);
        ctx.lineTo(sx + p.w / 2, y1 - 14);
      }
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(157, 123, 255, 0.65)';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      // Near-miss whoosh (cosmetic only; never affects the score).
      if (!this.passedPillars.has(s) && p.x0 + p.w < sim.orbX()) {
        this.passedPillars.add(s);
        const edge = p.side === 'top' ? y1 : y0;
        if (Math.abs(sim.orbY - edge) < 34 && this.hooks.onEvent) {
          this.hooks.onEvent({ type: 'nearmiss' });
        }
      }
    }

    // Finish gate (stage mode): a glowing arch at the target distance.
    if (sim.stage && sim.stage.finishDist > dist && sim.stage.finishDist < dist + WORLD_W + 60) {
      const gx = sim.stage.finishDist - dist;
      const c = cave.ceilAt(sim.stage.finishDist), f = cave.floorAt(sim.stage.finishDist);
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 215, 106, 0.9)';
      ctx.lineWidth = 4;
      ctx.shadowColor = '#ffd76a';
      ctx.shadowBlur = 16;
      ctx.beginPath();
      ctx.moveTo(gx, c - 6);
      ctx.lineTo(gx, f + 6);
      ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#ffd76a';
      for (let y = c + 8; y < f - 4; y += 22) {
        ctx.beginPath();
        ctx.moveTo(gx, y);
        ctx.lineTo(gx + 15, y + 5);
        ctx.lineTo(gx, y + 10);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    // Gems and pickups.
    for (const g of sim.gems) {
      const sx = g.x - dist;
      if (sx < -30 || sx > WORLD_W + 30) continue;
      const bob = Math.sin(ts / 260 + g.phase) * 2.5;
      if (g.kind === 'heart') {
        drawHeart(ctx, sx, g.y + bob, 11 + Math.sin(ts / 180 + g.phase) * 1.5);
        continue;
      }
      const big = g.kind === 'big';
      const r = big ? 10 : 6.5;
      ctx.save();
      ctx.translate(sx, g.y + bob);
      ctx.rotate(Math.PI / 4 + ts / 700);
      ctx.shadowColor = big ? '#ffd76a' : '#5ff2c8';
      ctx.shadowBlur = 12;
      ctx.fillStyle = big ? '#ffd76a' : '#5ff2c8';
      ctx.fillRect(-r / 1.4, -r / 1.4, r * 1.42, r * 1.42);
      ctx.restore();
    }

    // Monsters.
    for (const m of sim.monsters) {
      const sx = m.x - dist;
      if (sx < -50 || sx > WORLD_W + 50) continue;
      this.drawMonster(m, sx, ts);
    }

    // Bullets (violet once Seeker homing is active).
    const homingOn = sim.stats.homing > 0;
    ctx.strokeStyle = homingOn ? '#d8b4fe' : '#aef3ff';
    ctx.fillStyle = homingOn ? '#f3e8ff' : '#e8fbff';
    ctx.lineWidth = 2.4;
    for (const b of sim.bullets) {
      const sx = b.x - dist;
      ctx.beginPath();
      ctx.moveTo(sx - b.vx * 1.6, b.y - b.vy * 1.6);
      ctx.lineTo(sx, b.y);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(sx, b.y, 2.6, 0, Math.PI * 2);
      ctx.fill();
    }

    // Orb trail + orb.
    const orbY = this.prevOrbY + (sim.orbY - this.prevOrbY) * (this.paused || this.finished ? 1 : alpha);
    this.trail.push({ x: ORB_X, y: orbY });
    if (this.trail.length > 16) this.trail.shift();
    for (let i = 0; i < this.trail.length; i++) {
      const p = this.trail[i];
      const f = i / this.trail.length;
      ctx.globalAlpha = f * 0.35;
      ctx.fillStyle = '#ffb84d';
      ctx.beginPath();
      ctx.arc(p.x - (this.trail.length - i) * 2.2, p.y, ORB_R * f * 0.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    const blink = sim.invincible > 0 && Math.floor(ts / 90) % 2 === 0;
    ctx.save();
    ctx.translate(ORB_X, orbY);
    if (!blink) {
      const flap = Math.sin(ts / 55) * 0.7;
      ctx.fillStyle = 'rgba(220, 240, 255, 0.75)';
      for (const sgn of [-1, 1]) {
        ctx.save();
        ctx.rotate(sgn * (0.7 + flap * 0.4));
        ctx.beginPath();
        ctx.ellipse(sgn * 9, -8, 9, 4.2, sgn * 0.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      const glow = ctx.createRadialGradient(0, 0, 2, 0, 0, 30);
      glow.addColorStop(0, 'rgba(255, 214, 106, 0.95)');
      glow.addColorStop(0.35, 'rgba(255, 166, 66, 0.55)');
      glow.addColorStop(1, 'rgba(255, 140, 40, 0)');
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(0, 0, 30, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#ffe9a8';
      ctx.beginPath(); ctx.arc(0, 0, ORB_R - 3, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#3a2403';
      ctx.beginPath(); ctx.arc(4.5, -2, 2.1, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(4.5, 3.5, 1.6, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();

    if (sim.shield > 0) {
      ctx.strokeStyle = 'rgba(122, 199, 255, 0.8)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(ORB_X, orbY, ORB_R + 9 + Math.sin(ts / 200) * 1.5, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Wind streaks (visual only): slanted lines streaming past while a
    // gust blows, leaning with the gust's direction so the player can see
    // which way the wind is shoving the firefly.
    if (sim.wind && Math.abs(sim.wind) > 0.15 && !this.reduceMotion) {
      const dir = sim.wind > 0 ? 1 : -1;
      ctx.strokeStyle = 'rgba(174, 243, 255, 0.28)';
      ctx.lineWidth = 2;
      for (let i = 0; i < 9; i++) {
        const sx = ((i * 137 + ts * 0.22) % (WORLD_W + 120)) - 60;
        const sy = ((i * 211 + ts * 0.05) % WORLD_H);
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(sx + 34, sy + dir * 22);
        ctx.stroke();
      }
    }

    // Particles.
    const live = [];
    for (const p of this.particles) {
      p.x += p.vx; p.y += p.vy; p.vy += 0.03; p.life--;
      if (p.life <= 0) continue;
      live.push(p);
      ctx.globalAlpha = Math.max(0, p.life / p.max);
      ctx.fillStyle = p.color;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2); ctx.fill();
    }
    this.particles = live;
    ctx.globalAlpha = 1;

    // Floating score texts.
    const liveTexts = [];
    ctx.font = 'bold 16px Tahoma, sans-serif';
    ctx.textAlign = 'center';
    for (const ft of this.texts) {
      ft.y -= 0.7; ft.life--;
      if (ft.life <= 0) continue;
      liveTexts.push(ft);
      ctx.globalAlpha = Math.min(1, ft.life / 22);
      ctx.fillStyle = ft.color;
      ctx.fillText(ft.text, ft.x, ft.y);
    }
    this.texts = liveTexts;
    ctx.globalAlpha = 1;

    ctx.restore();
  }

  drawCaveSide(dist, isTop) {
    const ctx = this.ctx, cave = this.cave;
    ctx.beginPath();
    ctx.moveTo(-4, isTop ? -4 : WORLD_H + 4);
    for (let sx = -4; sx <= WORLD_W + 16; sx += 16) {
      const wx = dist + sx;
      const y = isTop ? cave.ceilAt(wx) : cave.floorAt(wx);
      ctx.lineTo(sx, y);
    }
    ctx.lineTo(WORLD_W + 4, isTop ? -4 : WORLD_H + 4);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, isTop ? 0 : WORLD_H - 160, 0, isTop ? 160 : WORLD_H);
    if (isTop) { grad.addColorStop(0, '#120a2a'); grad.addColorStop(1, '#241447'); }
    else { grad.addColorStop(0, '#241447'); grad.addColorStop(1, '#0e0820'); }
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.beginPath();
    for (let sx = -4; sx <= WORLD_W + 16; sx += 16) {
      const wx = dist + sx;
      const y = isTop ? cave.ceilAt(wx) : cave.floorAt(wx);
      if (sx === -4) ctx.moveTo(sx, y); else ctx.lineTo(sx, y);
    }
    ctx.strokeStyle = isTop ? 'rgba(75, 225, 195, 0.55)' : 'rgba(157, 123, 255, 0.55)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = 'rgba(120, 90, 220, 0.5)';
    for (let sx = 0; sx < WORLD_W; sx += 46) {
      const wx = dist + sx;
      const col = Math.floor(wx / 46);
      const h = 8 + vhash(col * 17 + (isTop ? 3 : 9)) * 20;
      const y = isTop ? cave.ceilAt(wx) : cave.floorAt(wx);
      ctx.beginPath();
      ctx.moveTo(sx, y);
      ctx.lineTo(sx + 7, y);
      ctx.lineTo(sx + 3.5, isTop ? y + h : y - h);
      ctx.closePath();
      ctx.fill();
    }
  }

  drawMonster(m, sx, ts) {
    const ctx = this.ctx;
    paintMonster(ctx, m, sx, m.y, ts);
    if (m.maxHp > 1) {
      const w = m.r * 1.7;
      ctx.fillStyle = 'rgba(10, 6, 24, 0.65)';
      ctx.fillRect(sx - w / 2, m.y - m.r - 13, w, 5);
      ctx.fillStyle = '#7dffb0';
      ctx.fillRect(sx - w / 2, m.y - m.r - 13, (w * m.hp) / m.maxHp, 5);
    }
  }
}

export const MONSTER_COLORS = {
  bat: '#c9a7ff', slime: '#7dffb0', dart: '#ffd166', splitter: '#ff9de2', brute: '#ffb37a', boss: '#ff6b6b',
};

// Paints one monster centred at (x, y) — shared by the game renderer and
// the How-to-Play score table icons, so the pictures always match.
export function paintMonster(ctx, m, x, y, ts) {
  const wob = 1 + Math.sin(ts / 170 + m.phase) * 0.06;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(wob, 1 / wob);
  const colors = { bat: '#9d7bff', slime: '#3ddc84', dart: '#f5b93f', splitter: '#f06ec8', brute: '#ff8a5c', boss: '#ff5c5c' };
  const dark = { bat: '#6a4bd0', slime: '#23a562', dart: '#c78d1d', splitter: '#b83a96', brute: '#d95f33', boss: '#a11f1f' };
  if (m.type === 'bat') {
    const flap = Math.sin(ts / 70 + m.phase) * 0.55;
    ctx.fillStyle = dark.bat;
    for (const sgn of [-1, 1]) {
      ctx.save();
      ctx.rotate(sgn * flap * 0.5);
      ctx.beginPath();
      ctx.moveTo(sgn * 6, 0);
      ctx.lineTo(sgn * 24, -8 - flap * 6);
      ctx.lineTo(sgn * 25, 4);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }
  if (m.type === 'brute' || m.type === 'boss') {
    ctx.fillStyle = m.type === 'boss' ? dark.boss : dark.brute;
    const n = m.type === 'boss' ? 3 : 2;
    const step = m.type === 'boss' ? 11 : 9;
    for (let i = -n; i <= n; i++) {
      ctx.beginPath();
      ctx.moveTo(i * step - 4, -m.r + 6);
      ctx.lineTo(i * step, -m.r - (m.type === 'boss' ? 13 : 8));
      ctx.lineTo(i * step + 4, -m.r + 6);
      ctx.closePath();
      ctx.fill();
    }
  }
  if (m.type === 'dart') ctx.scale(1.45, 0.78); // sleek and stretched: it is FAST
  const body = ctx.createRadialGradient(-m.r * 0.3, -m.r * 0.3, 2, 0, 0, m.r * 1.15);
  body.addColorStop(0, colors[m.type]);
  body.addColorStop(1, dark[m.type]);
  ctx.fillStyle = body;
  ctx.beginPath(); ctx.arc(0, 0, m.r, 0, Math.PI * 2); ctx.fill();
  if (m.type === 'splitter') {
    // Two-lobed body: it visibly holds the two slimes it splits into.
    ctx.beginPath(); ctx.arc(-m.r * 0.52, m.r * 0.42, m.r * 0.52, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(m.r * 0.52, m.r * 0.42, m.r * 0.52, 0, Math.PI * 2); ctx.fill();
  }
  if (m.type === 'dart') {
    ctx.fillStyle = dark.dart;
    ctx.beginPath();
    ctx.moveTo(m.r * 0.7, -m.r * 0.4);
    ctx.lineTo(m.r * 1.5, 0);
    ctx.lineTo(m.r * 0.7, m.r * 0.4);
    ctx.closePath();
    ctx.fill();
  }
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.arc(-m.r * 0.34, -m.r * 0.18, m.r * 0.2, 0, Math.PI * 2); ctx.fill();
  ctx.beginPath(); ctx.arc(m.r * 0.3, -m.r * 0.18, m.r * 0.17, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#221133';
  ctx.beginPath(); ctx.arc(-m.r * 0.42, -m.r * 0.18, m.r * 0.1, 0, Math.PI * 2); ctx.fill();
  ctx.beginPath(); ctx.arc(m.r * 0.22, -m.r * 0.18, m.r * 0.085, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = 'rgba(20, 8, 40, 0.7)';
  ctx.lineWidth = 1.8;
  ctx.beginPath(); ctx.arc(0, m.r * 0.28, m.r * 0.34, 0.15 * Math.PI, 0.85 * Math.PI); ctx.stroke();
  ctx.restore();
}

// Paints one monster type onto a small standalone canvas (score table).
export function drawMonsterIcon(canvas, type) {
  const ctx = canvas.getContext('2d');
  const r = { bat: 13, slime: 15, dart: 11, splitter: 16, brute: 17, boss: 20 }[type] || 14;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  paintMonster(ctx, { type, r, phase: 40, hp: 1, maxHp: 1 }, canvas.width / 2, canvas.height / 2, 300);
}

export function drawHeart(ctx, x, y, s) {
  ctx.save();
  ctx.translate(x, y);
  ctx.shadowColor = '#ff7a93';
  ctx.shadowBlur = 12;
  ctx.fillStyle = '#ff5c7a';
  ctx.beginPath();
  ctx.moveTo(0, s * 0.85);
  ctx.bezierCurveTo(-s * 1.25, -s * 0.15, -s * 0.62, -s * 1.05, 0, -s * 0.42);
  ctx.bezierCurveTo(s * 0.62, -s * 1.05, s * 1.25, -s * 0.15, 0, s * 0.85);
  ctx.fill();
  ctx.restore();
}

// Menu backdrop: a slow, calm fly-through of the same cave (visual only).
export function drawMenuScene(canvas, ts) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const s = w / WORLD_W;
  const dist = ts * 0.045;
  const cave = makeCave(777);
  ctx.setTransform(s, 0, 0, s, 0, 0);
  const sky = ctx.createLinearGradient(0, 0, 0, WORLD_H);
  sky.addColorStop(0, '#0a0618');
  sky.addColorStop(1, '#180d38');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, WORLD_W, WORLD_H);
  for (const isTop of [true, false]) {
    ctx.beginPath();
    ctx.moveTo(-4, isTop ? -4 : WORLD_H + 4);
    for (let sx = -4; sx <= WORLD_W + 16; sx += 16) {
      const y = isTop ? cave.ceilAt(dist + sx) : cave.floorAt(dist + sx);
      ctx.lineTo(sx, y);
    }
    ctx.lineTo(WORLD_W + 4, isTop ? -4 : WORLD_H + 4);
    ctx.closePath();
    ctx.fillStyle = isTop ? '#1c1138' : '#140b2a';
    ctx.fill();
    ctx.beginPath();
    for (let sx = -4; sx <= WORLD_W + 16; sx += 16) {
      const y = isTop ? cave.ceilAt(dist + sx) : cave.floorAt(dist + sx);
      if (sx === -4) ctx.moveTo(sx, y); else ctx.lineTo(sx, y);
    }
    ctx.strokeStyle = isTop ? 'rgba(75,225,195,0.5)' : 'rgba(157,123,255,0.5)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }
  const oy = cave.centerAt(dist + 300) + Math.sin(ts / 480) * 22;
  const glow = ctx.createRadialGradient(300, oy, 2, 300, oy, 34);
  glow.addColorStop(0, 'rgba(255, 214, 106, 0.95)');
  glow.addColorStop(0.4, 'rgba(255, 166, 66, 0.5)');
  glow.addColorStop(1, 'rgba(255, 140, 40, 0)');
  ctx.fillStyle = glow;
  ctx.beginPath(); ctx.arc(300, oy, 34, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#ffe9a8';
  ctx.beginPath(); ctx.arc(300, oy, 10, 0, Math.PI * 2); ctx.fill();
}
