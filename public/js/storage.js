// Local persistence: settings, stage progress, best scores, anonymous player id.
// No personal data is stored — the player id is a random local identifier.
const KEY = 'onehop.v1';

const defaults = {
  lang: 'fa', sound: true, reduceMotion: false, controlMode: 'hold',
  playerId: null, playerName: '',
  // Stage progress: best score and earned stars per stage id, plus the
  // highest unlocked stage (stage 1 is always open).
  stageBest: {}, stageStars: {}, unlockedStage: 1,
  tutorialSeen: false, gardenSeen: false,
};

export function loadState() {
  try {
    const raw = localStorage.getItem(KEY);
    const state = raw ? { ...defaults, ...JSON.parse(raw) } : { ...defaults };
    if (!state.playerId) {
      state.playerId = 'p-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      saveState(state);
    }
    return state;
  } catch {
    return { ...defaults, playerId: 'p-local' };
  }
}

export function saveState(state) {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* storage unavailable */ }
}
