// Shared helpers for the wp2cf pipeline (Node.js edition). Node 22+, built-in fetch. Mirrors php_wp2cf lib/util.php.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns';
import { dom, textContent } from './dom.mjs';

dns.setDefaultResultOrder('ipv4first'); // like CURLOPT_IPRESOLVE_V4 in the PHP edition (broken IPv6 on some hosts)
export const UA = 'Mozilla/5.0 (compatible; wp2cf-migrator/1.0)';

export const logmsg = (...a) => process.stderr.write('[wp2cf] ' + a.join(' ') + '\n');
export function fail(m, code = 1) { process.stderr.write(m + '\n'); process.exit(code); }
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** CLI args: --key value | --key=value | --flag ; positionals in o._ */
export function cliArgs(argv = process.argv.slice(2)) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const s = a.slice(2), eq = s.indexOf('=');
      if (eq >= 0) o[s.slice(0, eq)] = s.slice(eq + 1);
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) o[s] = argv[++i];
      else o[s] = true;
    } else o._.push(a);
  }
  return o;
}

// ---------- PHP-compatible string helpers (so both editions produce identical output) ----------
/** PHP trim(): only " \t\n\r\0\x0B" (JS trim() also strips NBSP and Unicode spaces) */
export const phpTrim = (s, chars = ' \\t\\n\\r\\0\\x0B') => s.replace(new RegExp(`^[${chars}]+|[${chars}]+$`, 'g'), '');
export const rtrimSlash = (s) => s.replace(/\/+$/, '');
/** whitespace class of a PCRE pattern without /u (ASCII only) */
export const WS = '[\\t\\n\\x0B\\f\\r ]';
export const rawurlencode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
export function rawurldecode(s) {
  try { return decodeURIComponent(s); }
  catch { return s.replace(/(%[0-9a-fA-F]{2})+/g, (m) => { try { return decodeURIComponent(m); } catch { return m; } }); }
}
export const urldecode = (s) => rawurldecode(s.replace(/\+/g, ' '));
export const encPath = (p) => p.split('/').map(rawurlencode).join('/');
export const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');
/** json_encode(..., JSON_UNESCAPED_SLASHES|JSON_UNESCAPED_UNICODE): like JSON.stringify, but U+2028/2029 escaped */
export const jsonEncode = (v, indent) => JSON.stringify(v, null, indent).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
/** PHP 0-indexed byte compare (strcmp) for sorting */
export const strcmp = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return Buffer.compare(x, y); };
export const hash36 = (s) => BigInt('0x' + crypto.createHash('sha1').update(s).digest('hex').slice(0, 12)).toString(36);

// ---------- HTTP ----------
/** One fetch → {ok, status, url (final), body (Buffer), text(), headers (lowercase), error} — never throws. */
async function fetchOne(url, o = {}) {
  const headers = { 'user-agent': UA };
  if (o.accept) headers.accept = o.accept;
  try {
    const r = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(120_000) });
    const body = Buffer.from(await r.arrayBuffer());
    const h = {};
    r.headers.forEach((v, k) => { h[k] = v; });
    let status = r.status, error = '';
    // a 200 with an empty body (some origins do this under concurrent load) is a failed fetch, not an empty file
    if (status >= 200 && status < 300 && status !== 204 && body.length === 0 && h['content-length'] !== '0') { status = 0; error = 'empty body'; }
    return { ok: status >= 200 && status < 300, status, url: r.url || url, body, headers: h, error };
  } catch (e) {
    return { ok: false, status: 0, url, body: Buffer.alloc(0), headers: {}, error: String(e.cause?.code || e.message || e) };
  }
}
export const bodyText = (r) => r.body.toString('utf8');

export async function httpGet(url, o = {}) {
  const tries = o.tries ?? 4;
  let last = { ok: false, status: 0, url, body: Buffer.alloc(0), headers: {}, error: '' };
  for (let i = 0; i < tries; i++) {
    const r = await fetchOne(url, o);
    if (r.status === 429 || r.status >= 500 || r.status === 0) { last = r; await sleep(1500 * (i + 1) ** 2 / (r.status === 0 ? 2 : 1)); continue; }
    return r;
  }
  return last;
}

/** Fetch many URLs ({key: url}) with at most `limit` in flight. Returns {key: response}. */
export async function httpMulti(urls, limit = 6, o = {}) {
  limit = Math.max(1, limit); // 0 would start nothing and return no results
  const keys = Object.keys(urls);
  const out = {};
  let next = 0;
  const worker = async () => { while (next < keys.length) { const k = keys[next++]; out[k] = await fetchOne(urls[k], o); } };
  await Promise.all(Array.from({ length: Math.min(limit, keys.length) }, worker));
  const res = {};
  for (const k of keys) res[k] = out[k];
  return res;
}

/** Retrying concurrent fetch: failed (429/5xx/network) URLs are retried up to `tries` times. */
export async function httpMany(urls, limit = 6, tries = 3, o = {}) {
  const res = await httpMulti(urls, limit, o);
  for (let t = 1; t < tries; t++) {
    const retry = Object.keys(res).filter((k) => res[k].status === 0 || res[k].status === 429 || res[k].status >= 500);
    if (!retry.length) break;
    await sleep(t * 2000);
    const again = await httpMulti(Object.fromEntries(retry.map((k) => [k, urls[k]])), Math.max(1, Math.floor(limit / 2)), o);
    Object.assign(res, again);
  }
  return res;
}

export class HttpError extends Error { constructor(m, code) { super(m); this.code = code; } }
/** GET JSON; some hosts prepend garbage (BOM, PHP notices). Returns [data, headers] or throws HttpError. */
export async function httpJson(url) {
  const r = await httpGet(url, { accept: 'application/json' });
  if (!r.ok) throw new HttpError(`HTTP ${r.status} ${url}`, r.status);
  let t = bodyText(r);
  const i = t.search(/[[{]/);
  if (i > 0) t = t.slice(i);
  try { return [JSON.parse(t), r.headers]; } catch { throw new HttpError(`bad JSON ${url}`, 0); }
}

// ---------- files ----------
export function readJson(p, fallback = null) {
  try { const d = JSON.parse(fs.readFileSync(p, 'utf8')); return d ?? fallback; } catch { return fallback; }
}
export function writeFile(p, v) {
  const d = path.dirname(p);
  try { fs.mkdirSync(d, { recursive: true }); } catch { fail(`cannot create folder ${d} (a file with that name exists?)`); }
  try { fs.writeFileSync(p, v); } catch { fail(`cannot write ${p}`); }
}
/** Decode JSONC (wrangler.jsonc): line and block comments and trailing commas outside strings. Null if invalid. */
export function jsoncDecode(s) {
  let out = '';
  const n = s.length;
  for (let i = 0; i < n; i++) {
    const c = s[i];
    if (c === '"') { // copy a string literal as is
      let j = i + 1;
      while (j < n && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      out += s.slice(i, j + 1); i = j; continue;
    }
    if (c === '/' && s[i + 1] === '/') { while (i < n && s[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); if (e < 0) return null; i = e + 1; continue; }
    if (c === ',') { // drop a comma followed only by whitespace/comments before } or ]
      const rest = s.slice(i + 1).replace(/^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/, '');
      if (rest !== '' && (rest[0] === '}' || rest[0] === ']')) continue;
    }
    out += c;
  }
  try { const d = JSON.parse(out); return d && typeof d === 'object' ? d : null; } catch { return null; }
}
export const writeJson = (p, v) => writeFile(p, jsonEncode(v, 4) + '\n');
export const rrmdir = (d) => fs.rmSync(d, { recursive: true, force: true });
/** All files below dir: {'/a/b': size}, sorted by path */
export function listFiles(dir) {
  const o = {};
  if (!fs.existsSync(dir)) return o;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile()) o['/' + path.relative(dir, f).split(path.sep).join('/')] = fs.statSync(f).size;
    }
  };
  walk(dir);
  return Object.fromEntries(Object.entries(o).sort((a, b) => strcmp(a[0], b[0])));
}
export function copyTree(src, dst) {
  for (const rel of Object.keys(listFiles(src))) {
    const d = path.dirname(dst + rel);
    try { fs.mkdirSync(d, { recursive: true }); } catch { fail(`cannot create folder ${d} (a file with that name exists?)`); }
    try { fs.copyFileSync(src + rel, dst + rel); } catch { fail(`cannot copy ${src}${rel} to ${dst}${rel}`); }
  }
}

/** Frontmatter: `key: <json>` lines (JSON ⊂ YAML) — trivially parseable, still human-editable. */
export function frontmatter(obj, body) {
  const lines = [];
  for (const [k, v] of Object.entries(obj)) if (v !== null && v !== undefined) lines.push(k + ': ' + jsonEncode(v));
  return '---\n' + lines.join('\n') + '\n---\n' + body + '\n';
}
export function parseFrontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return [{}, raw];
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const mm = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!mm) continue;
    try { fm[mm[1]] = JSON.parse(mm[2]); } catch { fm[mm[1]] = null; }
  }
  return [fm, raw.slice(m[0].length)];
}

// ---------- URLs ----------
export function siteHosts(origin) { const h = new URL(origin).hostname.replace(/^www\./, ''); return [h, `www.${h}`]; }
/** html_entity_decode for the entities that matter in URLs */
const decodeEntities = (s) => s.replace(/&(amp|lt|gt|quot|#0?39|apos|#x27|#38);/gi, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#039': "'", apos: "'", '#x27': "'", '#38': '&' })[e.toLowerCase()] ?? m);
/** Resolve u against base like PHP resolve_url(). Returns {scheme, host, port, path, query, fragment} or null. */
export function resolveUrl(u, base) {
  u = decodeEntities(u).trim();
  if (u === '' || /^(mailto|tel|javascript|data|sms):/i.test(u)) return null;
  let b;
  try { b = new URL(base); } catch { return null; }
  if (u.startsWith('//')) u = b.protocol + u;
  let p;
  try { p = new URL(u, b); } catch { return null; }
  if (!/^https?:$/.test(p.protocol) || !p.hostname) return null;
  // keep the path as written (PHP parse_url does not re-encode), only dot segments are normalised
  const raw = u.match(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i);
  let pathPart;
  if (raw) pathPart = raw[1] || '/';
  else if (u.startsWith('/')) pathPart = u.split(/[?#]/)[0];
  else if (u.startsWith('?') || u.startsWith('#')) pathPart = basePath(base);
  else pathPart = basePath(base).replace(/[^/]*$/, '') + u.split(/[?#]/)[0];
  const segs = [];
  for (const s of pathPart.split('/')) { if (s === '..') segs.pop(); else if (s !== '.') segs.push(s); }
  let pth = segs.join('/');
  if (pth === '' || pth[0] !== '/') pth = '/' + pth.replace(/^\/+/, '');
  const rawQ = u.match(/^[^?#]*\?([^#]*)/);
  const query = rawQ ? rawQ[1] : (u.startsWith('#') ? (b.search ? b.search.slice(1) : '') : '');
  const fragM = u.match(/#(.*)$/);
  return { scheme: p.protocol.slice(0, -1), host: p.hostname.toLowerCase(), port: p.port, path: pth, query: query || undefined, fragment: fragM ? fragM[1] : undefined };
}
function basePath(base) { const m = base.match(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i); return (m && m[1]) || '/'; }
/** Path of a URL if it belongs to the site, else null. Keeps trailing slash, drops query/hash. */
export function sitePath(u, base, hosts) {
  const p = resolveUrl(u, base);
  if (!p || !hosts.includes(p.host)) return null;
  return decodedPath(p.path);
}
/** Percent-decode a URL path and remove dot segments again, so an encoded "%2E%2E%2F" cannot climb out of the
 *  site root (the path is used for file names). Null for paths with NUL bytes. */
export function decodedPath(pth) {
  let d = rawurldecode(pth);
  if (d.includes('\0')) return null;
  const segs = [];
  for (const s of d.split('/')) { if (s === '..') { if (segs.length > 1) segs.pop(); } else if (s !== '.') segs.push(s); }
  d = segs.join('/');
  return d === '' || d[0] !== '/' ? '/' + d.replace(/^\/+/, '') : d;
}
export const CONTENT_QUERY = /^(query-\d+-page|paged|page|page_id|p|cat|tag|author|m|year|monthnum|day|cpage|e-page-[\w-]+|product-page)$/;
/** Static path for a same-site URL whose query string selects content, else null:
 *  /blogs/?query-9-page=2 → {from:'/blogs/?query-9-page=2', to:'/blogs/query-9-page/2/', base:'/blogs/', key:'query-9-page=2'} */
export function queryPath(u, base, hosts) {
  const p = resolveUrl(u, base);
  if (!p || !hosts.includes(p.host) || !p.query) return null;
  const kept = parseStrPairs(p.query).filter(([k, v]) => CONTENT_QUERY.test(k) && /^[\w-]+$/.test(v));
  if (!kept.length) return null;
  kept.sort((a, b) => strcmp(a[0], b[0]));
  const bp = decodedPath(p.path);
  if (bp === null) return null;
  const key = kept.map(([k, v]) => `${k}=${v}`).join('&');
  const dir = bp.endsWith('/') ? bp : `${bp}/`;
  const to = dir + kept.map(([k, v]) => (/^(paged|page)$/.test(k) ? `page/${v}/` : `${k}/${v}/`)).join('');
  return { from: `${bp}?${key}`, to, base: bp, key };
}
export function parseStrPairs(q) {
  const out = [];
  for (const part of q.split('&')) { if (part === '') continue; const i = part.indexOf('='); out.push(i < 0 ? [urldecode(part), ''] : [urldecode(part.slice(0, i)), urldecode(part.slice(i + 1))]); }
  return out;
}
/** Rewrite absolute same-site URLs to root-relative: https://site.com/a -> /a ; https:\/\/site.com\/a -> \/a */
export function relativize(s, hosts) {
  for (const h of hosts) {
    const esc = escRe(h);
    s = s.replace(new RegExp('https?:\\\\\\/\\\\\\/' + esc + '(?:\\\\\\/|(?=["\'\\s?#)<,]|$))', 'g'), '\\/');
    s = s.replace(new RegExp('(?<![\\w.-])(?:https?:)?\\/\\/' + esc + '(?:\\/|(?=["\'\\s?#)<,]|$))', 'g'), '/');
  }
  return s;
}
export function slugify(s) {
  s = s.toLowerCase().replace(/đ/g, 'd').normalize('NFD').replace(/\p{Mn}/gu, '');
  s = s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return s === '' ? 'item' : s;
}
export function workspace(dir) {
  return { root: dir, survey: `${dir}/migration/survey.json`, raw: `${dir}/migration/raw`, report: `${dir}/migration/report.md`,
    content: `${dir}/content`, data: `${dir}/content/_data`, public: `${dir}/public` };
}
export const realOr = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
/** text of an HTML fragment, whitespace collapsed (PHP text_of: /\s+/u) */
export const textOf = (html) => textContent(dom('<body>' + html).body ?? { type: 'root', children: [] }).replace(/\s+/gu, ' ').trim();
