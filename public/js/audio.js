// Tiny WebAudio synth for UI and gameplay feedback. No audio files.
let ctx = null;
let enabled = true;

export function setSoundEnabled(v) { enabled = v; }

function tone(freq, dur = 0.08, type = 'sine', gain = 0.05, when = 0, slideTo = null) {
  if (!enabled) return;
  try {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    const t0 = ctx.currentTime + when;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
    g.gain.setValueAtTime(gain, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(ctx.destination);
    osc.start(t0); osc.stop(t0 + dur);
  } catch { /* audio unavailable */ }
}

export const sfx = {
  click: () => tone(660, 0.05, 'triangle', 0.04),
  // Rising pitch with the combo makes long kill chains feel rewarding.
  kill: (combo = 1) => {
    const base = 480 + Math.min(combo, 15) * 45;
    tone(base, 0.07, 'square', 0.028);
    tone(base * 1.5, 0.1, 'sine', 0.04, 0.04);
  },
  gem: (streak = 0) => tone(880 + (streak % 8) * 60, 0.07, 'sine', 0.035),
  hurt: () => { tone(200, 0.18, 'sawtooth', 0.05, 0, 90); },
  block: () => tone(320, 0.09, 'triangle', 0.045),
  whoosh: () => tone(1200, 0.12, 'sine', 0.016, 0, 300),
  levelup: () => { [523, 659, 784, 1046].forEach((f, i) => tone(f, 0.13, 'triangle', 0.05, i * 0.07)); },
  place: () => { tone(520, 0.06, 'triangle', 0.045); tone(780, 0.08, 'triangle', 0.035, 0.05); },
  discard: () => tone(420, 0.08, 'sine', 0.035, 0, 300),
  clear: () => { [392, 523, 659, 784].forEach((f, i) => tone(f, 0.16, 'triangle', 0.05, i * 0.05)); },
  resume: () => tone(740, 0.07, 'triangle', 0.04),
  win: () => { [523, 659, 784, 1046, 1318].forEach((f, i) => tone(f, 0.15, 'triangle', 0.05, i * 0.09)); },
  lose: () => { [392, 330, 262, 196].forEach((f, i) => tone(f, 0.18, 'triangle', 0.045, i * 0.12)); },
};
