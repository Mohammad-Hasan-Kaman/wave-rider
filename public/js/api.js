// Independent API layer. The game never talks to the network directly except
// through this module, so the Edge base URL can change without touching gameplay.
// Base URL resolution: window.ONEHOP_API_BASE, else same-origin ('' -> '/api/...').

const base = (typeof window !== 'undefined' && window.ONEHOP_API_BASE) || '';

async function call(path, options = {}, timeoutMs = 6000) {
  const started = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(base + path, {
      ...options,
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    const latencyMs = Math.round(performance.now() - started);
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok === false) {
      return { ok: false, error: (data && data.error) || ('http-' + res.status), latencyMs };
    }
    return { ...data, latencyMs };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'timeout' : 'network', latencyMs: Math.round(performance.now() - started) };
  } finally {
    clearTimeout(timer);
  }
}

export const api = {
  health: () => call('/api/health'),
  // scope 'total' (sum of per-stage bests) or 'stage' with a stage number.
  leaderboard: (scope, playerId, stage) => call(
    '/api/leaderboard?scope=' + encodeURIComponent(scope) +
    (stage ? '&stage=' + stage : '') +
    (playerId ? '&playerId=' + encodeURIComponent(playerId) : ''),
  ),
  submitScore: (payload) => call('/api/score', { method: 'POST', body: JSON.stringify(payload) }, 10000),
};
