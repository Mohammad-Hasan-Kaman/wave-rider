// WAVE RIDER frontend convenience re-exports: the stage table and run
// configs live in the shared deterministic core (core.js) so the client
// and the Edge validator always agree on them.
export { STAGES, stageConfig, stageSeed, starsFor, runConfig } from './core.js';
