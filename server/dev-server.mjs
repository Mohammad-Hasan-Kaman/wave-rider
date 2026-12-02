// Local development server: serves public/ statically and mounts the exact
// Arvan Edge worker (edge/worker.js) under /api/* using a fetch-event harness,
// so local behaviour matches production as closely as possible.
//
// Usage: node server/dev-server.mjs [port]
// Env:   STORE_URL / STORE_TOKEN  -> use the REST storage adapter
//        AI_API_URL / AI_API_KEY  -> enable the AI Mission Director adapter
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(root, 'public');
const port = Number(process.argv[2] || process.env.PORT || 8787);

// --- Load the worker exactly as the Edge runtime would ---
let fetchHandler = null;
const workerCode = readFileSync(join(root, 'edge/worker.js'), 'utf8');
const sandbox = {
  console, URL, Request, Response, Headers, fetch, AbortController,
  setTimeout, clearTimeout, Date, Math, JSON, Map, Set, Promise, Error, TypeError,
  addEventListener: (type, fn) => { if (type === 'fetch') fetchHandler = fn; },
};
sandbox.env = {
  STORE_URL: process.env.STORE_URL || '',
  STORE_TOKEN: process.env.STORE_TOKEN || '',
  AI_API_URL: process.env.AI_API_URL || '',
  AI_API_KEY: process.env.AI_API_KEY || '',
  AI_MODEL: process.env.AI_MODEL || '',
  EC_URL: 'http://localhost:' + port,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(workerCode, sandbox);
if (!fetchHandler) throw new Error('worker did not register a fetch handler');

function callWorker(req, bodyChunks) {
  return new Promise((resolve, reject) => {
    const url = 'http://localhost:' + port + req.url;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(',') : v);
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(bodyChunks);
    const request = new Request(url, { method: req.method, headers, body });
    const event = { request, respondWith: (p) => Promise.resolve(p).then(resolve, reject) };
    fetchHandler(event);
  });
}

// --- Static files ---
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    try {
      if (req.url.startsWith('/api/')) {
        const workerRes = await callWorker(req, chunks);
        res.writeHead(workerRes.status, Object.fromEntries(workerRes.headers.entries()));
        res.end(Buffer.from(await workerRes.arrayBuffer()));
        return;
      }
      let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (path === '/') path = '/index.html';
      const file = normalize(join(publicDir, path));
      if (!file.startsWith(publicDir) || !existsSync(file) || !statSync(file).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
      res.end(readFileSync(file));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('server error: ' + e.message);
    }
  });
});

server.listen(port, () => {
  console.log('ONE HOP dev server: http://localhost:' + port + '  (API storage: ' + (process.env.STORE_URL ? 'rest' : 'memory — dev only') + ')');
});
