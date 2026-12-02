# موج‌سوار | WAVE RIDER

![Wave Rider banner](assets/banner.jpg)

Telegram channel: https://t.me/mohaka_programmer

**Play it live:** https://wave-rider.mohammadhasankaman-xwoyo.arvanedge.ir/

A browser flying-adventure game built for the ArvanCloud **Game On Edge**
contest. A little firefly soars through a magical neon cave: hold to rise,
release to fall, dodge the crystal pillars while your shots take down waves
of cute monsters — then spend their gems on a garden of power blocks.

**One game, three proven loops fused together:**

1. **One-button wave flight** (the Space Waves format) — hold = rise,
   release = fall, thread the cave without crashing. Three hearts forgive
   mistakes.
2. **Survivors** (the Vampire Survivors loop) — monsters swarm in, the
   firefly auto-fires at the nearest one, kills drop gems, gems fill an XP
   bar and trigger level-ups.
3. **Block puzzle** (the Block Blast payoff) — every level-up deals three
   coloured blocks to place on a personal 6×6 **Power Garden**. Each colour
   is a power family (Flame = firepower, Wave = lives & shields, Leaf = gem
   magnet & healing, Star = score multiplier, Seeker = homing shots).
   Completing a full row or column clears it for a big bonus and a family
   reward. Blocks can be rotated before placing — the garden shows a ghost
   of the rotated shape before you commit.

## Features

- **One-button flight** — hold to rise, release to fall; heavy momentum
  physics with real rise/fall accelerations, weak damping and high speed
  caps, so control is about timing, not tapping.
- **12 stages** with rising speed, denser spawns, new monster types,
  narrower caves, more pillars and stronger wind — and a boss guarding the
  finish of stages 4, 8 and 12.
- **Wind gusts** — deterministic wind bands push the orb up or down,
  flipping direction every band, always capped below the fall
  acceleration, so the wind can slow a descent to a hover but never trap
  the orb against a wall.
- **Surges** — twice per stage, at 30% and again at 75% of its length, a
  denser monster wave arrives with a pillar cluster and a warning banner.
- **Power Garden** — a 6×6 block puzzle that powers the run: five colour
  families, line clears, family rewards, rotation with ghost preview.
- **Deterministic scoring** — one formula, identical on client and server;
  the result card breaks the total into five lines that always sum to it.
- **Verified scores** — every online score is replayed and recomputed on
  ArvanCloud Edge before it is accepted (see *Anti-cheat* below).
- **Leaderboards** — per-stage boards (best per player) plus a global
  board that sums each player's best score on every stage.
- **No install, no account, no personal data.** Desktop, tablet and mobile.
- **UI in Persian (RTL, default) and English (LTR).**
- **Fully playable offline**; online, scores are verified at the edge.
- **Synthesised sound effects** (WebAudio, no audio files).
- **63 automated tests** (`node:test`), including bots that play the game
  end to end.

## Screenshots

Real captures from the live game.

| Main menu | Stage select |
|---|---|
| ![Main menu](assets/screenshots/menu.png) | ![Stage select](assets/screenshots/stages.png) |

| Flying through the cave | Power Garden (level-up) |
|---|---|
| ![Gameplay](assets/screenshots/gameplay.png) | ![Power Garden](assets/screenshots/power-garden.png) |

| Stage clear — 3 stars |
|---|
| ![Stage clear](assets/screenshots/result.png) |

## Stages

The main mode is **12 stages**, each harder than the last (faster scroll,
denser spawns, new monster types, narrower cave, more pillars). Every stage
has the same clear goal, stated on its intro card:

> **Reach the finish gate with at least the target score, before the time
> runs out.**

Winning a stage unlocks the next one and earns **1–3 stars** (2 stars from
135% of the target, 3 from 175%). The result card offers a **Next Stage**
button after a win (on stage 12 it offers a replay instead). Progress, best
scores and stars persist in `localStorage`. There is no endless mode and no
daily challenge.

| # | Stage | Target | Distance | Time cap | Wind | Boss |
|---|---|---|---|---|---|---|
| 1 | Calm Cave — غار آرام | 665 | 850 m | ~85 s | 0.05 | — |
| 2 | Wind Tunnel — تونل باد | 1,610 | 1,134 m | ~104 s | 0.08 | — |
| 3 | Sharp Turns — پیچ‌های تند | 1,260 | 1,417 m | ~123 s | 0.14 | — |
| 4 | Waking Pillars — ستون‌های بیدار | 1,400 | 1,701 m | ~142 s | 0.18 | **Boss** |
| 5 | Bat Rain — باران خفاش | 2,660 | 2,079 m | ~161 s | 0.21 | — |
| 6 | Deep Rift — شکاف عمیق | 3,010 | 2,457 m | ~180 s | 0.24 | — |
| 7 | Gem Storm — طوفان گوهر | 3,990 | 2,835 m | ~198 s | 0.27 | — |
| 8 | Dark Spiral — مارپیچ تاریک | 5,670 | 3,213 m | ~217 s | 0.29 | **Boss** |
| 9 | Gale — تندباد | 6,230 | 3,591 m | ~236 s | 0.31 | — |
| 10 | Monster Den — لانه غول‌ها | 6,790 | 4,158 m | ~265 s | 0.33 | — |
| 11 | Final Rush — شتاب نهایی | 7,770 | 4,725 m | ~293 s | 0.35 | — |
| 12 | Heart of the Cave — قلب غار | 9,240 | 5,292 m | ~321 s | 0.36 | **Boss** |

### What makes a stage hard

- **Heavy flight:** the firefly has real momentum — strong rise/fall
  accelerations, weak damping (it overshoots) and high speed caps, so the
  controls demand timing instead of casual tapping. The collision radius
  stays smaller than the drawn orb, and there are still 3 hearts.
- **Wind gusts:** deterministic wind bands push the orb up or down (shown
  by the HUD wind arrow, streaks on screen and a banner), and the direction
  flips every band — band 1 pushes down, band 2 up, and so on, so the next
  gust can be read from the one before it. Gusts are capped below the fall
  acceleration, so the wind can slow a descent to a hover but never trap
  the orb against a wall. Stage 1 has only a whisper of wind, so a
  first-timer still learns in near-calm air.
- **Surges:** twice per stage — at 30% and again at 75% of its length — a
  denser monster wave arrives with a pillar cluster and a warning banner,
  and spawns run twice as fast for 1200 units.
- **Length:** stages run ~40% longer than the previous version, with targets
  and time caps scaled to match.

### Monsters

| Monster | Base points | Behaviour |
|---|---|---|
| Slime | 10 | Slow; two shots |
| Bat | 20 | Flutters; one shot |
| Dart | 15 | Very fast, zigzags; one shot |
| Splitter | 30 | Bursts into two small slimes when killed |
| Brute | 50 | Big and tough; sometimes drops a **heart** pickup (+1 life) |
| Boss (Final Boss) | 200 | Guards the finish of stages 4, 8 and 12; very tough, always drops a **heart** pickup |

The boss has 26 HP, spawns once, 2,200 units before the finish gate, with
a warning banner. Killing it drops a heart plus four gems and two big
gems. A Brute drops a heart with a 35% chance.

## How to play

Hold to rise, release to fall — that is the whole flight control. Thread
the cave without touching the walls or the crystal pillars, shoot the
monsters (the firefly auto-fires at the nearest one), collect their gems,
and reach the finish gate with at least the target score before the time
runs out. Spend level-ups in the Power Garden to grow stronger for the
later, faster stages.

## Controls

| Input | Action |
|---|---|
| Hold mouse / touch / `Space` | Rise |
| Release | Fall |
| Move the mouse (Settings → pointer-follow control) | The orb eases toward the pointer |
| Tap a block, tap a garden cell | Place the block (level-up screen) |
| Rotate button or `R` key | Turn the selected block — hover it first to preview the rotated shape as a ghost |
| Skip button | Trade the selected block for +30 points |

The game screen fills the whole browser viewport; a fullscreen button sits
in the HUD. The flight is deliberately demanding (heavy momentum, wind
gusts, narrow caves) but always fair: a collision radius smaller than the
drawn orb, 3 hearts, a wind cap that preserves control authority, and the
Power Garden explains itself in plain words: every block is labelled with
its effect, hovering a placement previews any row/column it would complete
together with the exact bonus, hovering Rotate ghosts the after-rotation
footprint, and the first level-up shows a three-step hint that never
appears again.

## Power Garden

Every level-up deals three coloured blocks. Tap a block, tap a cell on
your 6×6 garden to place it. Completing a full row or column clears it
for **+250 points per line** and a reward from the family that dominates
the cleared cells. A block you do not want can be discarded for **+30
points**.

| Family | Colour | What its cells do | Line-clear reward |
|---|---|---|---|
| Flame | Red | Stronger shots (damage +1 per 5 cells) and a faster fire rate | +1 damage per line |
| Wave | Blue | More max hearts (3 → 5) and longer invincibility after a hit | +1 shield per line (absorbs a hit) |
| Leaf | Green | Wider gem-magnet radius | Heal hearts |
| Star | Yellow | Score multiplier `1 + 0.05 × yellow cells` | +150 points per line |
| Seeker | Purple | Homing shots (one level per 5 cells) | +1 homing level per line |

## Scoring (deterministic, identical on client and server)

The whole formula — nothing else adds or multiplies points, ever:

- **Kill:** the monster's fixed base points from the table above, × the
  Star multiplier (below), × the kill-combo multiplier (below), rounded.
  On screen a kill shows `+50`, or `50 ×1.25 = 63` while the combined
  multiplier is above ×1; the current multipliers and the live combo are
  always visible in the HUD.
- **Kill combo:** consecutive kills without taking a hit build a streak
  that multiplies kill points — streak 1–4: ×1, 5–9: ×1.25, 10–14: ×1.5,
  15–19: ×1.75, 20+: ×2. Any hit resets the streak (and the multiplier)
  to zero. Kills more than 200 ticks apart do not chain.
- **Near-miss:** threading past a crystal pillar with less than 40 units
  of clearance pays **+25**, once per pillar.
- **Gem:** +3 (big gem +10), × Star multiplier.
- **Garden line clear:** +250 per completed row/column, × Star multiplier;
  a Star-dominated clear pays an extra +150 per line.
- **Discarding a block:** +30, × Star multiplier. (All garden points —
  line clears, their Star bonus and discards — form the "garden bonuses"
  line of the result breakdown.)
- **Distance:** +1 per 14 world units flown. Never multiplied.
- **Star multiplier:** `1 + 0.05 × yellow (Star) cells` in the garden.

The game-over card breaks the total into exactly these five lines, which
always sum to the total: **kill points + gem points + garden bonuses +
distance points + near-miss points**.

## Quick start (local)

```sh
npm run build:worker   # builds edge/worker.js from edge/worker.src.js + shared core
npm run build:deploy   # builds edge/worker.deploy.js (statics + API in one file)
npm test               # 63 automated tests (node:test)
npm start              # dev server on http://localhost:8787
```

The dev server serves the static game from `public/` and mounts the exact
production Edge worker under `/api/*`, so local behaviour matches deployment.

## How it works

```
public/            Static game (no build step, ES modules, Canvas)
  js/core.js       Shared deterministic engine: stage table, cave
                   generation, wave physics, monster/gem simulation,
                   Power Garden, scoring. Pure — no DOM, no fetch, no
                   Math.random, fixed 60-tick step.
  js/game.js       Canvas rendering, particles, input, fixed-tick driver
  js/ui.js         Screens, stage select, HUD, garden overlay, leaderboard
  js/api.js        Independent API client layer (configurable base URL)
  js/i18n.js       FA (default, RTL) + EN string tables
  js/audio.js      WebAudio sound effects (synthesised, no files)
  js/storage.js    localStorage: settings, stage progress, anonymous id
edge/
  worker.src.js    Edge application source (handlers, validation, storage)
  worker.js        GENERATED single file — paste this into the Arvan panel
  worker.deploy.js GENERATED bundle: statics + API in one Edge app
server/
  dev-server.mjs   Local server: static files + the real worker under /api/*
  serve-deploy.mjs Local server for the deploy bundle (statics + API, one app)
  wr-kv/           The production leaderboard store (Node stdlib service,
                   systemd unit; runs on the VPS behind mhkaman.com/wr-kv/)
scripts/
  build-worker.mjs Inlines core.js into worker.src.js -> edge/worker.js
  build-deploy.mjs Builds the single-app deploy bundle
tests/             node:test suite + bots that play the game end-to-end
docs/              API.md, DEPLOYMENT.md, DATABASE.md
assets/            banner.jpg + screenshots used in this README
```

## Anti-cheat: scores are verified, never trusted

A run is fully described by `(seed, input log)` — hold toggles with tick
numbers, garden placements, discards. Each stage has its own seed (a hash
of the stage id and a fixed salt), and the worker only accepts that seed
for that stage. The client submits the log; the Edge worker verifies it
with the exact same simulation under the stage's parameters and accepts
the score only if the recomputed value matches the claim **exactly**.
Impossible logs (placements that don't fit, unresolved level-ups, runs
that never end) are rejected, each submission nonce can be used once, and
submissions are rate-limited.

A full replay of a long run costs more than one edge isolate's
per-request budget (measured live: a ~1200-tick replay completed, a
~2500-tick replay returned 500), so the client also records a snapshot of
the whole simulation state every 400 ticks and sends it with the score.
The worker verifies a few short segments instead of the whole log — the
first segment, the last two, and one middle segment picked with
server-side entropy — and a segment only counts if the replay lands
exactly on the submitted checkpoint (same tick, same state hash) or
finishes the run. Short runs without checkpoints are still verified by a
full replay (capped at 1000 inputs). See [docs/API.md](docs/API.md) for
the protocol and the error codes.

## Edge architecture: what runs at the edge, and why

The game is one ArvanCloud Edge app (`edge/worker.deploy.js`): the same
isolate serves the page and the API, so there is no origin server in the
request path at all.

- **Static serving is one map lookup.** The page, CSS, JS and favicon are
  embedded in the bundle as strings; a static request is a path lookup
  plus a `Response` build — no file reads, no parsing, no per-request
  computation. Versioned asset URLs (`file?v=<content-hash>`) are served
  with `Cache-Control: public, max-age=31536000, immutable`, so repeat
  visits never re-download or even re-validate them; the HTML pages (which
  carry the versioned URLs) get `max-age=300`, so a redeploy reaches
  everyone within five minutes without any purge. API responses carry
  `Cache-Control: no-store`.
- **Score verification runs at the edge**, in the same isolate, using the
  checkpoint segments above — a few hundred ticks of simulation per
  submission instead of a full multi-thousand-tick replay, which is what
  keeps a stage win inside the isolate's per-request budget.
- **The leaderboard runs at the edge** too: per-stage boards are stored
  per stage (best per player), and the global total is **precomputed** —
  every accepted submission refreshes `scores:total` from the stage list
  already in hand, so reading the total board costs a single store fetch
  instead of twelve parallel ones (the twelve-read aggregation survives
  only as a fallback when the precomputed key is missing). Only the
  durable bytes live elsewhere: the worker reads and writes them through
  the wr-kv KV-over-REST service (see
  [docs/DATABASE.md](docs/DATABASE.md)), one small file per key on the
  VPS, behind `https://mhkaman.com/wr-kv/`.
- **Score submission is one round-trip.** The worker's `POST /submit`
  endpoint on wr-kv checks and consumes the nonce, appends the entry and
  refreshes the precomputed total in a single store request. The earlier
  path needed three sequential round-trips and exceeded the edge
  isolate's ~3 s per-request budget, so wins were stored but their
  acknowledgement was lost. A replayed nonce returns 409, a full store
  503. See [docs/DATABASE.md](docs/DATABASE.md).

## Leaderboard

Scores are stored per stage (best per player per stage). The global board
is the **sum of each player's best score on every stage**, so finishing
more stages always counts. A per-stage board is available from the API
(`?scope=stage&stage=N`).

## Deployment

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the exact ArvanCloud panel
steps, [docs/API.md](docs/API.md) for the API contract, and
[docs/DATABASE.md](docs/DATABASE.md) for the storage adapter design
(Arvan Edge has no built-in database in its documented runtime, so scores
persist through a small KV-over-REST adapter; a clearly-labelled in-memory
adapter covers local development only).

The deployable artifact is `edge/worker.deploy.js` — one file, statics +
API, built with `npm run build:deploy`. It is attached to every
[release](https://github.com/Mohammad-Hasan-Kaman/wave-rider/releases).

## Tech stack

- **Game:** vanilla JavaScript (ES modules), Canvas 2D, WebAudio — no
  frameworks, no build step for the game itself.
- **Server:** Node.js, standard library only — no dependencies at all.
  The shared simulation core (`js/core.js`) is pure: no DOM, no fetch,
  no `Math.random`, a fixed 60-tick step, so the client and the edge
  worker can never disagree about a run.
- **Edge:** ArvanCloud Edge Computing — one isolate serves the page and
  the API (`edge/worker.deploy.js`).
- **Storage:** wr-kv, a small KV-over-REST service (Node stdlib, one JSON
  file per key, atomic writes, Bearer auth) behind `https://mhkaman.com/wr-kv/`.
- **Tests:** `node:test`, 63 tests, including bots that play the game
  end to end (`npm test`).

## Author

**Mohammad Hasan Kaman** — full-stack developer (Python, C#, Django /
FastAPI, AI applications, desktop and secure systems).

- Website: https://mhkaman.com
- GitHub: https://github.com/Mohammad-Hasan-Kaman
- Email: mohammadhasankaman@gmail.com

## License

MIT
