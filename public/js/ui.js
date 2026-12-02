// Screen flow and state glue for WAVE RIDER. Gameplay rules live in core.js,
// rendering in game.js, network in api.js — this module only coordinates.
import {
  STAGES, stageConfig, starsFor, MONSTER_SCORE, nextStageId,
  rotatedCells, rotatedFootprint, canPlace, GRID_W, GRID_H,
} from './core.js';
import { Game, drawMenuScene, drawMonsterIcon } from './game.js';
import { api } from './api.js';
import { STRINGS, t } from './i18n.js';
import { loadState, saveState } from './storage.js';
import { sfx, setSoundEnabled } from './audio.js';

const state = loadState();
let lang = state.lang || 'fa';
let game = null;
let hudTimer = null;
let currentRun = null; // {stageId, cfg}
let nextStageTarget = null; // stage the result card's Next button starts, or null
let introStage = null;  // stage id shown on the intro card
let lbScope = 'total';
let apiUp = false;
let selOffer = -1;
let selRot = 0;
let lastHover = null;   // last garden cell hovered (for the rotation ghost)
let gemSoundStreak = 0;
let hintStage = 0;
let pendingClearText = ''; // last line-clear reward, repeated in the HUD on resume

const MONSTER_TYPES = ['slime', 'bat', 'dart', 'splitter', 'brute', 'boss'];

const $ = (id) => document.getElementById(id);
function tr(key, vars) { return t(lang, key, vars); }
function starsStr(n) { return '★★★'.slice(0, n) + '☆☆☆'.slice(0, 3 - n); }

function applyI18n() {
  document.documentElement.lang = lang;
  document.documentElement.dir = STRINGS[lang].dir;
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = tr(el.getAttribute('data-i18n'));
  });
  renderHowto();
  renderMenuBest();
  renderStages();
}

function show(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  window.scrollTo(0, 0);
}

function renderMenuBest() {
  const total = Object.values(state.stageBest).reduce((a, b) => a + b, 0);
  const stars = Object.values(state.stageStars).reduce((a, b) => a + b, 0);
  const el = $('menu-best');
  if (el) el.textContent = total;
  const st = $('menu-stars');
  if (st) st.textContent = stars + '/' + STAGES.length * 3;
}

// --- Stage select + intro card ---
function renderStages() {
  const grid = $('stage-grid');
  if (!grid) return;
  grid.innerHTML = '';
  for (const s of STAGES) {
    const unlocked = s.id <= (state.unlockedStage || 1);
    const card = document.createElement('button');
    card.className = 'stage-card' + (unlocked ? '' : ' locked');
    card.disabled = !unlocked;
    const stars = state.stageStars[s.id] || 0;
    card.innerHTML =
      '<span class="stage-num">' + s.id + '</span>' +
      '<span class="stage-name"></span>' +
      '<span class="stage-stars">' + (unlocked ? starsStr(stars) : '🔒') + '</span>' +
      '<span class="stage-target">' + tr('target') + ': ' + s.targetScore + '</span>';
    card.querySelector('.stage-name').textContent = STRINGS[lang].stageNames[s.id - 1];
    if (unlocked) card.addEventListener('click', () => { sfx.click(); openIntro(s.id); });
    grid.appendChild(card);
  }
}

function openIntro(id) {
  introStage = id;
  const cfg = stageConfig(id);
  $('intro-title').textContent = tr('stage') + ' ' + id + ' — ' + STRINGS[lang].stageNames[id - 1];
  $('intro-goal').textContent = tr('stageGoal', { t: cfg.targetScore });
  $('intro-best').textContent = state.stageBest[id] || 0;
  $('intro-stars').textContent = starsStr(state.stageStars[id] || 0);
  $('stage-intro').classList.remove('hidden');
}

// --- How to play ---
function renderHowto() {
  const wrap = $('howto-steps');
  if (!wrap) return;
  const icons = ['orb', 'gem', 'grid', 'orb'];
  wrap.innerHTML = '';
  STRINGS[lang].howtoSteps.forEach((step, i) => {
    const div = document.createElement('div');
    div.className = 'howto-step';
    div.innerHTML = '<div class="howto-icon ' + icons[i] + '"></div><div><h3></h3><p></p></div>';
    div.querySelector('h3').textContent = step.h;
    div.querySelector('p').textContent = step.b;
    wrap.appendChild(div);
  });
  // Monster score table: the game's own canvas art + the fixed base points.
  const table = $('howto-scores');
  table.innerHTML = '';
  MONSTER_TYPES.forEach((type, i) => {
    const row = document.createElement('div');
    row.className = 'score-row';
    const cv = document.createElement('canvas');
    cv.width = 52; cv.height = 52;
    cv.className = 'score-icon';
    const mid = document.createElement('div');
    mid.className = 'score-mid';
    const name = document.createElement('strong');
    name.textContent = STRINGS[lang].monsterNames[i];
    const desc = document.createElement('span');
    desc.textContent = STRINGS[lang].monsterDescs[i];
    mid.appendChild(name);
    mid.appendChild(desc);
    const pts = document.createElement('strong');
    pts.className = 'score-pts';
    pts.textContent = MONSTER_SCORE[type] + ' ' + tr('pointsWord');
    row.appendChild(cv);
    row.appendChild(mid);
    row.appendChild(pts);
    table.appendChild(row);
    drawMonsterIcon(cv, type);
  });
  const legend = $('howto-colors');
  legend.innerHTML = '';
  STRINGS[lang].colorNames.forEach((name, c) => {
    const row = document.createElement('div');
    row.className = 'color-row';
    row.innerHTML = '<span class="color-chip c' + c + '"></span><span class="cname"></span><span class="cpower"></span>';
    row.querySelector('.cname').textContent = name;
    row.querySelector('.cpower').textContent = STRINGS[lang].colorPowers[c];
    legend.appendChild(row);
  });
}

// --- Tutorial hints (first run only) ---
function showHint(text, ms = 3600) {
  const el = $('hint-bubble');
  el.textContent = text;
  el.classList.remove('hidden');
  el.style.opacity = '1';
  clearTimeout(showHint._t);
  showHint._t = setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.classList.add('hidden'), 420);
  }, ms);
}

// --- Gameplay ---
function startRun(stageId) {
  const cfg = stageConfig(stageId);
  currentRun = { stageId, cfg };
  nextStageTarget = null;
  pendingClearText = '';
  show('screen-game');
  $('pause-box').classList.add('hidden');
  $('result-box').classList.add('hidden');
  $('levelup-box').classList.add('hidden');
  $('hint-bubble').classList.add('hidden');
  $('hud-announce').classList.add('hidden');
  $('game-mode-label').textContent = tr('stage') + ' ' + stageId + ' — ' + STRINGS[lang].stageNames[stageId - 1] +
    ' · ' + tr('target') + ': ' + cfg.targetScore;
  if (game) game.destroy();
  gemSoundStreak = 0;
  hintStage = state.tutorialSeen ? 99 : 0;
  game = new Game($('board'), {
    onEvent: onGameEvent,
    onLevelup: openLevelup,
    onFinish: onRunFinish,
  });
  game.reduceMotion = state.reduceMotion;
  game.controlMode = state.controlMode || 'hold';
  game.start(cfg.seed, cfg);
  startHud();
  if (hintStage === 0) { showHint(tr('hintHold'), 4200); hintStage = 1; }
}

// Turn a clear event's reward object (written by Simulation.checkClears,
// so it states exactly what was applied) into the plain-words prize line
// shown in the garden banner and repeated in the HUD after resuming.
function clearRewardText(ev) {
  const r = ev.reward || { points: ev.points, bonusKind: null, bonusAmount: 0 };
  let bonus = '';
  if (r.bonusKind === 'damage') bonus = tr('bonusDamage', { n: r.bonusAmount });
  else if (r.bonusKind === 'shield') bonus = tr('bonusShield', { n: r.bonusAmount });
  else if (r.bonusKind === 'heal') bonus = r.bonusAmount > 0 ? tr('bonusHeart', { n: r.bonusAmount }) : tr('bonusHeartFull');
  else if (r.bonusKind === 'points') bonus = tr('bonusPoints', { n: r.bonusAmount });
  else if (r.bonusKind === 'homing') bonus = tr('bonusHoming', { n: r.bonusAmount });
  return tr('clearBanner', { pts: r.points }) + (bonus ? tr('previewClearBonus', { bonus }) : '');
}

function showGardenBanner(text) {
  const el = $('garden-banner');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(showGardenBanner._t);
  showGardenBanner._t = setTimeout(() => el.classList.add('hidden'), 5000);
}

function showHudAnnounce(text, ms = 2500) {
  const el = $('hud-announce');
  el.textContent = text;
  el.classList.remove('hidden');
  el.style.opacity = '1';
  clearTimeout(showHudAnnounce._t);
  showHudAnnounce._t = setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.classList.add('hidden'), 420);
  }, ms);
}

function onGameEvent(ev) {
  switch (ev.type) {
    case 'kill': sfx.kill(ev.combo); break;
    case 'collect': {
      gemSoundStreak++;
      sfx.gem(gemSoundStreak);
      const sc = $('hud-score');
      sc.classList.remove('pulse');
      void sc.offsetWidth; // restart the pulse animation on rapid collects
      sc.classList.add('pulse');
      if (hintStage === 1) { showHint(tr('hintGems')); hintStage = 2; }
      break;
    }
    case 'heart': sfx.gem(3); break;
    case 'hurt': sfx.hurt(); break;
    case 'block': sfx.block(); break;
    case 'nearmiss': sfx.whoosh(); break;
    case 'boss': sfx.levelup(); showHudAnnounce(tr('bossWarning'), 3500); break;
    case 'wind': sfx.whoosh(); showHudAnnounce(tr('windWarning'), 2200); break;
    case 'surge': sfx.levelup(); showHudAnnounce(tr('surgeWarning'), 3500); break;
    case 'levelup': sfx.levelup(); break;
    case 'place': sfx.place(); renderGarden(); break;
    case 'discard': sfx.discard(); renderGarden(); break;
    case 'clear': {
      sfx.clear();
      pendingClearText = clearRewardText(ev);
      showGardenBanner(pendingClearText);
      renderGarden();
      break;
    }
    case 'resume':
      sfx.resume();
      if (pendingClearText) { showHudAnnounce(pendingClearText); pendingClearText = ''; }
      break;
  }
}

// One render of every HUD field from the live sim. The interval calls this
// every 100 ms, and onRunFinish calls it once more after stopping the
// interval: the fatal hit sets hearts to 0 in the same tick the run ends,
// so without this final render the HUD would freeze on the last pre-death
// value and still show a heart next to the "you died" card.
function renderHud() {
  if (!game || !game.sim) return;
  const sim = game.sim;
  $('hud-score').textContent = sim.score;
  $('hud-mult').textContent = '×' + sim.stats.scoreMult.toFixed(2);
  $('hud-combo').textContent = sim.combo >= 2 ? '×' + sim.combo : '';
  $('hud-hearts').textContent = '♥'.repeat(Math.max(0, sim.hearts)) + (sim.shield > 0 ? ' +' + sim.shield : '');
  $('hud-gems').textContent = sim.gemsCollected;
  $('hud-dist').textContent = Math.floor(sim.dist / 10) + ' ' + tr('meters');
  $('hud-level').textContent = sim.level;
  // Wind indicator: ↑ the gust lifts the orb, ↓ it shoves it down, – calm.
  $('hud-wind').textContent = sim.wind > 0.15 ? '↓' : sim.wind < -0.15 ? '↑' : '–';
  $('xp-fill').style.width = Math.min(100, Math.round((sim.xp / sim.xpNeed) * 100)) + '%';
}

function startHud() {
  stopHud();
  hudTimer = setInterval(renderHud, 100);
}
function stopHud() { if (hudTimer) clearInterval(hudTimer); hudTimer = null; }

// --- Power Garden overlay ---
function openLevelup() {
  selOffer = -1;
  selRot = 0;
  lastHover = null;
  $('garden-banner').classList.add('hidden');
  $('levelup-box').classList.remove('hidden');
  // The very first level-up explains itself in three short steps; once the
  // player has been through it, it never appears again.
  $('garden-tutorial').classList.toggle('hidden', !!state.gardenSeen);
  if (hintStage === 2) { showHint(tr('hintGrid'), 4200); hintStage = 3; }
  renderGarden();
  // The overlay is one persistent element, so its scroll position survives
  // from the previous level-up: without this the offers row — at the top
  // of the content — opens scrolled above the visible area, and no scroll
  // can reach it until something scrolls the box back (the original
  // defect-C symptom: offers half out of the overlay, clicks landing on
  // the canvas behind it).
  $('levelup-box').scrollTop = 0;
}

function miniGridHtml(shapeId, color, rot = 0) {
  const cells = rotatedCells(shapeId, rot);
  const w = Math.max(...cells.map((c) => c[0])) + 1;
  const h = Math.max(...cells.map((c) => c[1])) + 1;
  const filled = new Set(cells.map(([x, y]) => x + ',' + y));
  let html = '<div class="mini-grid" style="grid-template-columns:repeat(' + w + ',13px)">';
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      html += '<i class="' + (filled.has(x + ',' + y) ? 'f' + color : '') + '"></i>';
    }
  }
  return html + '</div>';
}

// Rotation preview: the selected block's card shows its current shape and
// the shape AFTER one more rotation side by side, with a spinning arrow
// between them — so what a rotation produces is obvious before it happens.
function renderRotCompare() {
  const box = $('rot-compare');
  const sim = game && game.sim;
  if (!sim || selOffer < 0 || !sim.offers || sim.offers[selOffer].used) {
    box.classList.add('hidden');
    return;
  }
  const offer = sim.offers[selOffer];
  $('rot-cur').innerHTML = miniGridHtml(offer.shapeId, offer.color, selRot);
  $('rot-next').innerHTML = miniGridHtml(offer.shapeId, offer.color, (selRot + 1) % 4);
  box.classList.remove('hidden');
}

function renderGarden() {
  const sim = game && game.sim;
  if (!sim || !sim.offers) return;
  // Offers.
  const wrap = $('offers');
  wrap.innerHTML = '';
  sim.offers.forEach((offer, i) => {
    const div = document.createElement('div');
    div.className = 'offer' + (offer.used ? ' used' : '') + (i === selOffer ? ' selected' : '');
    div.innerHTML = miniGridHtml(offer.shapeId, offer.color, i === selOffer ? selRot : 0) +
      '<span class="offer-name">' + STRINGS[lang].colorNames[offer.color] + '</span>' +
      '<span class="offer-effect">' + STRINGS[lang].colorEffects[offer.color] + '</span>';
    div.addEventListener('click', () => {
      if (offer.used) return;
      selOffer = i; selRot = 0;
      sfx.click();
      renderGarden();
    });
    wrap.appendChild(div);
  });
  renderRotCompare();
  // Grid.
  const garden = $('garden');
  garden.innerHTML = '';
  for (let y = 0; y < GRID_H; y++) {
    for (let x = 0; x < GRID_W; x++) {
      const v = sim.grid[y * GRID_W + x];
      const cell = document.createElement('button');
      cell.className = 'cell' + (v ? ' f' + (v - 1) : '');
      cell.setAttribute('aria-label', 'cell ' + x + ',' + y);
      cell.addEventListener('click', () => tryPlace(x, y));
      cell.addEventListener('pointerenter', () => previewAt(x, y));
      garden.appendChild(cell);
    }
  }
  garden.onpointerleave = () => {
    lastHover = null;
    previewCells();
    const line = $('garden-preview');
    line.textContent = '';
    line.className = 'garden-preview';
  };
  const pv = $('garden-preview');
  pv.textContent = '';
  pv.className = 'garden-preview';
  // Permanent legend: what each colour's full-line prize is, in plain words.
  const legend = $('garden-legend');
  legend.innerHTML = '';
  STRINGS[lang].colorNames.forEach((name, c) => {
    const row = document.createElement('div');
    row.className = 'legend-row';
    row.innerHTML = '<span class="color-chip c' + c + '"></span><span class="cname"></span><span></span>';
    row.querySelector('.cname').textContent = name;
    row.lastElementChild.textContent = STRINGS[lang].colorClearBonus[c];
    legend.appendChild(row);
  });
  const st = sim.stats;
  $('garden-stats').textContent = tr('statsLine', {
    d: st.damage, f: st.fireInterval, m: Math.round(st.magnetR), x: st.scoreMult.toFixed(2), h: st.homing,
  });
  $('btn-discard').disabled = selOffer < 0 || (sim.offers[selOffer] && sim.offers[selOffer].used);
  $('btn-rotate').disabled = selOffer < 0;
}

function clearGhosts() {
  document.querySelectorAll('.garden .cell').forEach((c) => c.classList.remove('preview-ok', 'preview-bad', 'will-clear', 'ghost-cur', 'ghost-next'));
}

function previewCells() {
  const sim = game && game.sim;
  clearGhosts();
  if (!sim || selOffer < 0 || !sim.offers || sim.offers[selOffer].used) return null;
  return rotatedCells(sim.offers[selOffer].shapeId, selRot);
}

// What would placing the selected block at (px, py) do? Computed with the
// same rules Simulation.checkClears applies, so the promised bonus is the
// bonus the player actually gets: fit check, completed lines, the dominant
// colour's family bonus, and points with the score multiplier included.
function placementInfo(px, py, rot = selRot) {
  const sim = game && game.sim;
  if (!sim || selOffer < 0 || !sim.offers) return null;
  const offer = sim.offers[selOffer];
  if (!offer || offer.used) return null;
  if (!canPlace(sim.grid, offer.shapeId, rot, px, py)) return { fits: false };
  const cells = rotatedCells(offer.shapeId, rot);
  const trial = sim.grid.slice();
  for (const [cx, cy] of cells) trial[(py + cy) * GRID_W + (px + cx)] = offer.color + 1;
  const cleared = new Set();
  let lines = 0;
  for (let y = 0; y < GRID_H; y++) {
    let full = true;
    for (let x = 0; x < GRID_W; x++) if (trial[y * GRID_W + x] === 0) { full = false; break; }
    if (full) { lines++; for (let x = 0; x < GRID_W; x++) cleared.add(y * GRID_W + x); }
  }
  for (let x = 0; x < GRID_W; x++) {
    let full = true;
    for (let y = 0; y < GRID_H; y++) if (trial[y * GRID_W + x] === 0) { full = false; break; }
    if (full) { lines++; for (let y = 0; y < GRID_H; y++) cleared.add(y * GRID_W + x); }
  }
  if (!lines) return { fits: true, lines: 0, cleared };
  const counts = [0, 0, 0, 0, 0];
  for (const idx of cleared) counts[trial[idx] - 1]++;
  let dominant = 0;
  for (let c = 1; c < 5; c++) if (counts[c] > counts[dominant]) dominant = c;
  const mult = sim.stats.scoreMult;
  // Same convention as the sim's reward object: pts is the line-clear score
  // alone; a Star bonus is reported separately, never folded into pts.
  const pts = Math.round(250 * lines * mult);
  let bonus = '';
  if (dominant === 0) bonus = tr('bonusDamage', { n: lines });
  else if (dominant === 1) bonus = tr('bonusShield', { n: lines });
  else if (dominant === 2) bonus = tr('bonusHeart', { n: lines });
  else if (dominant === 3) { const extra = Math.round(150 * lines * mult); bonus = tr('bonusPoints', { n: extra }); }
  else bonus = tr('bonusHoming', { n: lines });
  return { fits: true, lines, cleared, pts, bonus };
}

function paintFootprint(px, py, rot, cls) {
  const sim = game && game.sim;
  if (!sim || selOffer < 0 || !sim.offers) return;
  const garden = $('garden');
  for (const [x, y] of rotatedFootprint(sim.offers[selOffer].shapeId, rot, px, py)) {
    if (x < 0 || y < 0 || x >= GRID_W || y >= GRID_H) continue;
    garden.children[y * GRID_W + x].classList.add(cls);
  }
}

function previewAt(px, py) {
  lastHover = { x: px, y: py };
  const cells = previewCells();
  if (!cells) return;
  const info = placementInfo(px, py);
  const fits = !!(info && info.fits);
  const garden = $('garden');
  for (const [cx, cy] of cells) {
    const x = px + cx, y = py + cy;
    if (x < 0 || y < 0 || x >= GRID_W || y >= GRID_H) continue;
    garden.children[y * GRID_W + x].classList.add(fits ? 'preview-ok' : 'preview-bad');
    if (fits) garden.children[y * GRID_W + x].classList.add('ghost-cur');
  }
  const line = $('garden-preview');
  if (!fits) {
    line.textContent = tr('previewNoFit');
    line.className = 'garden-preview bad';
  } else if (info.lines > 0) {
    for (const idx of info.cleared) garden.children[idx].classList.add('will-clear');
    line.textContent = tr('previewClear', { pts: info.pts }) +
      (info.bonus ? tr('previewClearBonus', { bonus: info.bonus }) : '');
    line.className = 'garden-preview good';
  } else {
    line.textContent = tr('previewFits');
    line.className = 'garden-preview';
  }
}

// Rotation ghost: while the Rotate button is hovered/focused (before the
// click commits anything), the garden ALSO shows the after-rotation
// footprint as a violet ghost at the last hovered cell, next to the
// current rotation's solid highlight.
function showRotateGhost() {
  if (selOffer < 0 || !lastHover) return;
  paintFootprint(lastHover.x, lastHover.y, (selRot + 1) % 4, 'ghost-next');
}
function hideRotateGhost() {
  document.querySelectorAll('.garden .cell.ghost-next').forEach((c) => c.classList.remove('ghost-next'));
  if (lastHover) previewAt(lastHover.x, lastHover.y);
}

function doRotate() {
  if (selOffer < 0) return;
  selRot = (selRot + 1) % 4;
  sfx.click();
  hideRotateGhost();
  renderGarden();
  if (lastHover) previewAt(lastHover.x, lastHover.y);
}

function tryPlace(x, y) {
  if (selOffer < 0) return;
  const ok = game.levelupInput({ type: 'place', offer: selOffer, x, y, rot: selRot });
  if (ok) {
    const sim = game.sim;
    if (!sim.offers || sim.offers[selOffer].used) selOffer = -1;
    renderGarden();
    keepOffersVisible();
  }
}

// After a placement or a discard, renderGarden() rebuilds the overlay and
// the content height changes; without this, the offers row can end up
// scrolled above the overlay's visible area (with a centred scrollable
// flex box, the top of overflowing content is unreachable by scrolling).
// Scrolling the offers back into view keeps the next choice clickable.
function keepOffersVisible() {
  const offers = $('offers');
  if (offers && !$('levelup-box').classList.contains('hidden')) {
    offers.scrollIntoView({ block: 'nearest' });
  }
}

function closeLevelup() {
  $('levelup-box').classList.add('hidden');
}

// --- Run finish + score submission ---
// Submit a finished run and confirm it landed. The edge sometimes drops
// the 200 response after the write already succeeded (the Arvan <-> store
// round trip is flaky), so a failed first attempt is retried once with the
// SAME payload (same nonce); a 409 'replay-detected' on the retry means
// the first write landed. If both attempts fail, the stage board is read
// once and the score counts as saved when the player's best on that stage
// equals the submitted score.
async function submitScoreConfirmed(payload, score, stageId) {
  const first = await api.submitScore(payload);
  if (first.ok && first.verified) return { verified: true, rank: first.rank || null };
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const second = await api.submitScore(payload);
  if (second.ok && second.verified) return { verified: true, rank: second.rank || null };
  if (second.error === 'replay-detected') return { verified: true, rank: null };
  const board = await api.leaderboard('stage', state.playerId, stageId);
  if (board.ok && board.mine && board.mine.best === score) return { verified: true, rank: board.mine.rank };
  return { verified: false, rank: null };
}

async function onRunFinish(result, inputs) {
  stopHud();
  renderHud(); // final render: the sim now reports the end state (0 hearts
  // on a loss), so the HUD behind the result card cannot show a stale heart.
  const run = currentRun;
  const cfg = run.cfg;
  const stars = starsFor(cfg, result.score, result.won);
  let newBest = false;
  if (result.score > (state.stageBest[run.stageId] || 0)) {
    state.stageBest[run.stageId] = result.score;
    newBest = true;
  }
  if (stars > (state.stageStars[run.stageId] || 0)) state.stageStars[run.stageId] = stars;
  if (result.won && run.stageId >= (state.unlockedStage || 1) && run.stageId < STAGES.length) {
    state.unlockedStage = run.stageId + 1;
  }
  if (!state.tutorialSeen) { state.tutorialSeen = true; }
  saveState(state);
  renderMenuBest();
  renderStages();
  if (newBest || result.won) sfx.win(); else sfx.lose();

  // Loss title says WHY the run failed: a fatal hit says the player died
  // (plus what killed him), while a scoreless finish names its own reason
  // — time ran out, or the finish gate was crossed short of the target.
  const causeEl = $('result-cause');
  if (result.won) {
    $('result-title').textContent = tr('stageCleared');
    causeEl.classList.add('hidden');
  } else if (result.deathCause === 'time') {
    $('result-title').textContent = tr('timeUp');
    causeEl.classList.add('hidden');
  } else if (result.deathCause === 'gate') {
    $('result-title').textContent = tr('notEnoughScore');
    causeEl.classList.add('hidden');
  } else {
    $('result-title').textContent = tr('stageFailed');
    const causeKey = { cave: 'deathCave', pillar: 'deathPillar', monster: 'deathMonster' }[result.deathCause];
    if (causeKey) {
      causeEl.textContent = tr(causeKey);
      causeEl.classList.remove('hidden');
    } else {
      causeEl.classList.add('hidden');
    }
  }
  $('result-stars').textContent = starsStr(stars);
  $('result-newbest').classList.toggle('hidden', !newBest);
  const bd = result.breakdown;
  $('result-breakdown').innerHTML =
    '<div class="bd-row"><span>' + tr('bdKills') + '</span><strong>' + bd.kills + '</strong></div>' +
    '<div class="bd-row"><span>' + tr('bdGems') + '</span><strong>' + bd.gems + '</strong></div>' +
    '<div class="bd-row"><span>' + tr('bdLines') + '</span><strong>' + bd.lines + '</strong></div>' +
    '<div class="bd-row"><span>' + tr('bdDistance') + '</span><strong>' + bd.distance + '</strong></div>' +
    '<div class="bd-row"><span>' + tr('bdNear') + '</span><strong>' + bd.near + '</strong></div>' +
    '<div class="bd-row total"><span>' + tr('bdTotal') + '</span><strong>' + result.score + '</strong></div>';
  $('result-stats').textContent =
    tr('stage') + ' ' + run.stageId + ' · ' + Math.floor(result.distance / 10) + ' ' + tr('meters') +
    ' · ' + result.kills + ' ' + tr('kills') + ' · ' + result.gems + ' ' + tr('gems') + ' · ' + tr('level') + ' ' + result.level;
  // Next-stage button: after a win it offers the following stage (the card
  // never auto-advances); after the final stage it offers a replay instead
  // of a stage 13 that does not exist; after a loss it stays hidden.
  const nextBtn = $('btn-result-next');
  nextStageTarget = nextStageId(run.stageId, result.won);
  if (result.won && nextStageTarget) {
    nextBtn.textContent = tr('nextStage');
    nextBtn.classList.remove('hidden');
  } else if (result.won) {
    nextBtn.textContent = tr('replayStage');
    nextBtn.classList.remove('hidden');
  } else {
    nextBtn.classList.add('hidden');
  }
  $('result-box').classList.remove('hidden');

  const verifyEl = $('result-verify');
  verifyEl.textContent = tr('submitting');
  const payload = {
    mode: 'stage',
    stage: run.stageId,
    seed: cfg.seed,
    inputs,
    claimedScore: result.score,
    playerId: state.playerId,
    playerName: state.playerName || '',
    nonce: state.playerId + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
  };
  // Run checkpoints let the edge worker verify a few short segments
  // instead of replaying the whole log (see core.js); short runs have
  // none and are verified by a full replay on the server.
  if (game && game.checkpoints && game.checkpoints.length) payload.checkpoints = game.checkpoints;
  const saved = await submitScoreConfirmed(payload, result.score, run.stageId);
  if (saved.verified) {
    apiUp = true;
    verifyEl.textContent = tr('savedVerified') + (saved.rank ? ' — ' + tr('rank') + ': ' + saved.rank : '');
  } else {
    verifyEl.textContent = tr('savedLocal');
  }
}

// --- Leaderboard (total board: sum of per-stage bests) ---
async function loadLeaderboard() {
  const r = await api.leaderboard(lbScope, state.playerId);
  const list = $('lb-list');
  list.innerHTML = '';
  if (!r.ok) {
    $('lb-status').textContent = tr('savedLocal');
    $('lb-mine').textContent = '';
    return;
  }
  apiUp = true;
  $('lb-status').textContent = (!r.entries || !r.entries.length) ? tr('noScores') : '';
  (r.entries || []).forEach((e, i) => {
    const li = document.createElement('li');
    if (e.playerId === state.playerId) li.className = 'me';
    const who = document.createElement('span');
    who.textContent = (i + 1) + '. ' + (e.name || tr('anonymous')) +
      (e.stages ? ' · ' + e.stages + ' ' + tr('stage') : '');
    const val = document.createElement('strong');
    val.textContent = e.score;
    li.appendChild(who);
    li.appendChild(val);
    list.appendChild(li);
  });
  $('lb-mine').textContent = r.mine ? tr('yourRank') + ': ' + r.mine.rank + ' — ' + tr('best') + ': ' + r.mine.best : '';
}

// --- Wiring ---
function init() {
  setSoundEnabled(state.sound);
  $('set-lang').value = lang;
  $('set-sound').checked = state.sound;
  $('set-motion').checked = state.reduceMotion;
  $('set-control').value = state.controlMode || 'hold';
  $('set-name').value = state.playerName || '';

  const nav = (id, fn) => $(id).addEventListener('click', () => { sfx.click(); fn(); });
  nav('btn-play', () => { $('stage-intro').classList.add('hidden'); show('screen-stages'); });
  nav('btn-leaderboard', () => { show('screen-leaderboard'); loadLeaderboard(); });
  nav('btn-howto', () => show('screen-howto'));
  nav('btn-settings', () => show('screen-settings'));
  nav('btn-about', () => show('screen-about'));
  nav('btn-start-stage', () => { if (introStage) startRun(introStage); });
  nav('btn-intro-close', () => $('stage-intro').classList.add('hidden'));
  document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', () => { sfx.click(); show('screen-menu'); }));

  $('btn-pause').addEventListener('click', () => {
    if (game && game.sim && game.sim.state === 'play' && !game.finished) {
      game.setPaused(true);
      $('pause-box').classList.remove('hidden');
    }
  });
  $('btn-resume').addEventListener('click', () => { $('pause-box').classList.add('hidden'); if (game) game.setPaused(false); });
  $('btn-restart').addEventListener('click', () => { $('pause-box').classList.add('hidden'); startRun(currentRun.stageId); });
  $('btn-quit').addEventListener('click', () => { if (game) { game.destroy(); game = null; } stopHud(); show('screen-menu'); });
  $('btn-result-retry').addEventListener('click', () => startRun(currentRun.stageId));
  $('btn-result-next').addEventListener('click', () => {
    // A win before the final stage goes onward; a win on stage 12 replays it.
    startRun(nextStageTarget || currentRun.stageId);
  });
  $('btn-result-stages').addEventListener('click', () => { show('screen-stages'); });
  $('btn-result-menu').addEventListener('click', () => show('screen-menu'));

  // Power Garden controls.
  $('btn-rotate').addEventListener('click', doRotate);
  $('btn-rotate').addEventListener('pointerenter', showRotateGhost);
  $('btn-rotate').addEventListener('pointerleave', hideRotateGhost);
  $('btn-rotate').addEventListener('focus', showRotateGhost);
  $('btn-rotate').addEventListener('blur', hideRotateGhost);
  window.addEventListener('keydown', (e) => {
    if ((e.key === 'r' || e.key === 'R') && !$('levelup-box').classList.contains('hidden')) doRotate();
  });
  $('btn-discard').addEventListener('click', () => {
    if (selOffer < 0) return;
    if (game.levelupInput({ type: 'discard', offer: selOffer })) { selOffer = -1; renderGarden(); keepOffersVisible(); }
  });
  $('btn-done').addEventListener('click', () => {
    if (!state.gardenSeen) { state.gardenSeen = true; saveState(state); }
    if (game.levelupInput({ type: 'resume' })) closeLevelup();
  });
  $('btn-garden-gotit').addEventListener('click', () => {
    state.gardenSeen = true;
    saveState(state);
    $('garden-tutorial').classList.add('hidden');
    sfx.click();
  });

  $('btn-fullscreen').addEventListener('click', () => {
    try {
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen();
    } catch { /* fullscreen not available here */ }
    if (game) setTimeout(() => game.fitCanvas(), 80);
  });
  document.addEventListener('fullscreenchange', () => {
    if (game) setTimeout(() => game.fitCanvas(), 80);
  });

  $('set-lang').addEventListener('change', (e) => { lang = e.target.value; state.lang = lang; saveState(state); applyI18n(); });
  $('set-sound').addEventListener('change', (e) => { state.sound = e.target.checked; setSoundEnabled(state.sound); saveState(state); });
  $('set-motion').addEventListener('change', (e) => { state.reduceMotion = e.target.checked; saveState(state); if (game) game.reduceMotion = state.reduceMotion; });
  $('set-control').addEventListener('change', (e) => { state.controlMode = e.target.value; saveState(state); if (game) game.controlMode = state.controlMode; });
  $('set-name').addEventListener('change', (e) => { state.playerName = e.target.value.slice(0, 24); saveState(state); });

  // Animated menu backdrop (calm single scene when motion is reduced).
  const scene = $('menu-scene');
  const drawStatic = () => drawMenuScene(scene, 1200);
  if (state.reduceMotion) {
    drawStatic();
  } else {
    const anim = (ts) => {
      if ($('screen-menu').classList.contains('active')) drawMenuScene(scene, ts);
      requestAnimationFrame(anim);
    };
    requestAnimationFrame(anim);
  }

  applyI18n();
  api.health().then((r) => { apiUp = !!r.ok; });
}

document.addEventListener('DOMContentLoaded', init);
