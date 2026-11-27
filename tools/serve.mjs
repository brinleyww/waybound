// Zero-dependency static file server for local development.
//   node tools/serve.mjs [port=8080] [root=project root]
// Also importable:  const s = await startServer(0); ... await s.close();
// Serves with Cache-Control: no-store so edits always show up, and with the MIME types ES modules need.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(HERE, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

/**
 * @param {number} [port=8080]  0 picks a free port
 * @param {string} [root=PROJECT_ROOT]
 * @param {{quiet?: boolean, host?: string}} [opts]
 * @returns {Promise<{server: http.Server, port: number, url: string, close: () => Promise<void>}>}
 */
export function startServer(port = 8080, root = PROJECT_ROOT, opts = {}) {
  const base = path.resolve(root);
  const host = opts.host || '127.0.0.1';
  const server = http.createServer((req, res) => {
    const send = (status, body, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
      if (!opts.quiet) console.log(status + ' ' + req.method + ' ' + req.url);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'Method not allowed');
    let rel;
    try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return send(400, 'Bad request'); }
    let file = path.resolve(base, '.' + rel);
    if (file !== base && !file.startsWith(base + path.sep)) return send(403, 'Forbidden');
    fs.stat(file, (err, st) => {
      if (!err && st.isDirectory()) {
        if (!rel.endsWith('/')) { res.writeHead(301, { Location: rel + '/' }); return res.end(); }
        file = path.join(file, 'index.html');
      }
      fs.readFile(file, (err2, data) => {
        if (err2) return send(404, 'Not found: ' + rel);
        send(200, data, MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
      });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      resolve({
        server,
        port: actual,
        url: 'http://' + (host === '0.0.0.0' ? '127.0.0.1' : host) + ':' + actual + '/',
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); }),
      });
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.argv[2] ?? 8080);
  const root = process.argv[3] ? path.resolve(process.argv[3]) : PROJECT_ROOT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('usage: node tools/serve.mjs [port] [root]');
    process.exit(2);
  }
  startServer(port, root).then((s) => {
    console.log('Waybound dev server: ' + s.url + '  (root ' + root + ')');
  }, (e) => { console.error(String(e.message || e)); process.exit(1); });
}
