// Tiny static file server for the local visual compare (takes the place of `php -S` in the PHP edition).
// Usage: node serve.mjs <dir> <port>. GET/HEAD only, 127.0.0.1 only. /a/ → /a/index.html; unknown paths → 404.html.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? '.');
const port = parseInt(process.argv[3] ?? '8800', 10);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf',
};
const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };

http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { p = '/'; }
  let f = path.join(root, path.normalize(p));
  if (!f.startsWith(root)) f = root;
  let code = 200;
  if (!isFile(f)) {
    if (isFile(path.join(f, 'index.html'))) f = path.join(f, 'index.html');
    else if (isFile(f + '.html')) f += '.html';
    else { f = path.join(root, '404.html'); code = 404; }
  }
  if (!isFile(f)) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not Found'); return; }
  res.writeHead(code, { 'content-type': MIME[path.extname(f).toLowerCase()] ?? 'application/octet-stream' });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(f).pipe(res);
}).listen(port, '127.0.0.1');
