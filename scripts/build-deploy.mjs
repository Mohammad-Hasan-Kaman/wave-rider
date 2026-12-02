// Builds edge/worker.deploy.js: a single self-contained Edge app that serves
// BOTH the game statics and the API, so the whole game goes live with one
// paste into one Arvan Edge app — no separate static hosting or CDN origin.
//
//   node scripts/build-deploy.mjs
//
// Composition: edge/worker.src.js with the shared core inlined (exactly like
// scripts/build-worker.mjs) + an embedded static-asset map built from
// public/. Routing: /api/* -> the existing API handlers; GET / -> index.html;
// GET /styles.css and /js/<name> -> the embedded asset; anything else -> 404.
// Asset bodies are embedded via JSON.stringify, so backticks / ${ in the
// sources can never break out of the string literals.
//
// Edge performance: each asset gets a short content hash, and the HTML
// references it as `file?v=<hash>`. A versioned URL is immutable — the
// worker answers it with `Cache-Control: public, max-age=31536000,
// immutable`, so repeat visits never re-download it and never even
// re-validate. Unversioned requests (and the HTML pages, which carry the
// versioned URLs) get `max-age=300`, so a new deploy takes effect within
// five minutes without any purge. The assets live in memory as plain
// strings, so a static response is one map lookup plus a Response build —
// no per-request file reads, parsing, or computation.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// --- 1. The API worker, built exactly like build-worker.mjs ---
const core = readFileSync(join(root, 'public/js/core.js'), 'utf8')
  .replace(/^export\s+/gm, '')
  .replace(/^\/\/ ONE HOP shared deterministic core\./, '// --- Shared deterministic core (inlined from public/js/core.js) ---');
const src = readFileSync(join(root, 'edge/worker.src.js'), 'utf8');
if (!src.includes('/*__CORE__*/')) throw new Error('marker /*__CORE__*/ missing in worker.src.js');
let worker = src.replace('/*__CORE__*/', () => core);

// Route fetch events through the deploy router (API + statics) instead of
// the API-only handler.
const apiOnly = 'event.respondWith(handleRequest(event.request))';
if (!worker.includes(apiOnly)) throw new Error('fetch wiring not found in worker source');
worker = worker.replace(apiOnly, 'event.respondWith(handleDeployRequest(event.request))');

// --- 2. Embedded static assets from public/ ---
// The favicon is served at both /favicon.svg and /favicon.ico (same SVG
// body — browsers follow the Content-Type, so the legacy .ico request
// stops 404ing) because the icon link alone does not stop every browser
// from probing /favicon.ico.
const ASSETS = [
  { path: '/', file: 'public/index.html', type: 'text/html; charset=utf-8' },
  { path: '/index.html', file: 'public/index.html', type: 'text/html; charset=utf-8' },
  { path: '/styles.css', file: 'public/styles.css', type: 'text/css; charset=utf-8' },
  { path: '/favicon.svg', file: 'public/favicon.svg', type: 'image/svg+xml' },
  { path: '/favicon.ico', file: 'public/favicon.svg', type: 'image/svg+xml' },
  ...readdirSync(join(root, 'public/js')).filter((f) => f.endsWith('.js')).sort()
    .map((f) => ({ path: '/js/' + f, file: 'public/js/' + f, type: 'text/javascript; charset=utf-8' })),
];

// Short content hash per asset file; the HTML references each asset with
// `?v=<hash>`, which the worker treats as immutable (see handleDeployRequest).
const versionOf = {};
for (const { path, file } of ASSETS) {
  if (path === '/' || path === '/index.html') continue; // the HTML carries the versions; it is never versioned itself
  const body = readFileSync(join(root, file), 'utf8');
  versionOf[file] = createHash('sha256').update(body).digest('hex').slice(0, 8);
}

const assetEntries = ASSETS.map(({ path, file, type }) => {
  let body = readFileSync(join(root, file), 'utf8');
  if (path === '/' || path === '/index.html') {
    // Point the page at the versioned asset URLs so browsers cache them
    // forever and a redeploy still reaches everyone within five minutes.
    for (const [assetFile, hash] of Object.entries(versionOf)) {
      const rel = assetFile.replace(/^public\//, '');
      body = body.split('"' + rel + '"').join('"' + rel + '?v=' + hash + '"');
    }
  } else if (file.endsWith('.js')) {
    // The modules import each other with relative paths; version those
    // too, so every JS file the page pulls in is immutable-cached.
    for (const [assetFile, hash] of Object.entries(versionOf)) {
      const base = assetFile.split('/').pop();
      body = body.split("from './" + base + "'").join("from './" + base + '?v=' + hash + "'");
    }
  }
  return '  ' + JSON.stringify(path) + ': { type: ' + JSON.stringify(type) + ', body: ' + JSON.stringify(body) + ' },';
}).join('\n');

const deployTail = `
// ---------------- Embedded static assets (deploy bundle) ----------------
// Generated by scripts/build-deploy.mjs from public/. The Edge app serves
// the game page itself; /api/* still goes to the handlers above, untouched.
const STATIC_ASSETS = {
${assetEntries}
};

async function handleDeployRequest(request) {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/')) return handleRequest(request);
  if (request.method === 'GET' || request.method === 'HEAD') {
    const asset = STATIC_ASSETS[url.pathname];
    if (asset) {
      // A versioned URL is content-addressed: the bytes can never change
      // under that URL, so browsers may cache it for a year without ever
      // re-validating. Anything else is short-lived, so a redeploy reaches
      // everyone within five minutes.
      const immutable = url.searchParams.has('v');
      return new Response(asset.body, {
        status: 200,
        headers: {
          'Content-Type': asset.type,
          'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
        },
      });
    }
  }
  return fail('not-found', 404);
}
`;

const out = '// GENERATED by scripts/build-deploy.mjs — do not edit directly.\n' + worker + deployTail;
writeFileSync(join(root, 'edge/worker.deploy.js'), out);
console.log('edge/worker.deploy.js built (' + out.length + ' bytes, ' + ASSETS.length + ' static assets)');
