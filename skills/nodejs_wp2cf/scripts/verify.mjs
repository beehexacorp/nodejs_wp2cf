// Step 5 — verify the build (dist/) against the old site. Usage: node verify.mjs --out <workspace> [--strict-links]
// Checks: every crawled URL + every old-sitemap URL is served (file or redirect), internal links/assets resolve,
// Workers static-asset limits. Writes migration/verify.json; exit 1 if any old URL would 404.
// --strict-links: broken internal links/assets also fail (deploy.sh uses it for production).
import fs from 'node:fs';
import path from 'node:path';
import { cliArgs, fail, workspace, readJson, writeJson, listFiles, queryPath, rawurldecode, realOr, jsonEncode } from '../lib/util.mjs';

const ASSET_EXT_RE = /\.(jpe?g|png|gif|webp|avif|svg|ico|css|js|mjs|woff2?|ttf|otf|eot|mp4|webm|pdf)$/i;
const a = cliArgs();
const ws = workspace(realOr(a.out ?? '.'));
const dist = `${ws.root}/dist`;
if (!fs.existsSync(dist)) fail('no dist/ — run build.mjs first', 2);
const survey = readJson(ws.survey, {});
const crawl = readJson(`${ws.root}/migration/crawl.json`, { pages: {} });
const assetsJson = readJson(`${ws.root}/migration/assets.json`, { problems: [] });
const files = listFiles(dist);
const has = (f) => Object.hasOwn(files, f);
const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {}); // PHP writes an empty map as []

const redirects = [];
if (fs.existsSync(`${dist}/_redirects`)) for (const l of fs.readFileSync(`${dist}/_redirects`, 'utf8').split('\n')) {
  const parts = l.trim().split(/\s+/);
  if ((parts[0] ?? '') !== '' && !parts[0].startsWith('#') && parts[1] !== undefined) redirects.push([rawurldecode(parts[0]), parts[1]]);
}
const redirected = (p) => redirects.some(([f]) => f === p || f === p.replace(/\/+$/, '') || (f.endsWith('*') && p.startsWith(f.slice(0, -1))));
function normPath(p) {
  const segs = [];
  for (const s of p.split('/')) { if (s === '..') segs.pop(); else if (s !== '.') segs.push(s); }
  return segs.join('/');
}
function served(p) {
  const clean = normPath(p.split(/[?#]/)[0]);
  if (has(clean)) return 'file';
  const noSlash = clean.replace(/\/+$/, '');
  if (has(`${noSlash}/index.html`) || has(`${noSlash}.html`) || (clean === '/' && has('/index.html'))) return 'page';
  if (redirected(clean)) return 'redirect';
  return null;
}

let missingOld = [];
const basePath = readJson(`${ws.data}/site.json`, {}).basePath ?? '/';
const hosts = survey.hosts ?? [];
const origin = survey.origin ?? 'https://example.invalid';
const pages = obj(crawl.pages), queries = obj(crawl.queries);
// pages that were already gone on the old site (listed in its sitemap, but 404/410 when crawled)
const goneOnOld = new Set();
for (const [p, s] of crawl.failures ?? []) if (s === 404 || s === 410) goneOnOld.add(p);
// sample runs only promise their 3 target pages
let oldPaths;
if (crawl.sample) oldPaths = crawl.sample.targets.filter((p) => Object.hasOwn(pages, p));
else oldPaths = [...new Set([
  ...Object.keys(pages).filter((p) => !Object.hasOwn(queries, p)),
  ...(survey.sitemapPaths ?? []).filter((p) => !goneOnOld.has(p)),
].filter((p) => p.startsWith(basePath)))];
const oldSet = new Set(oldPaths);
for (const p of oldPaths) if (!served(p)) missingOld.push(p);

// old query URLs (/blogs/?query-9-page=2, /?p=12): a static host serves the base page for them, so they are covered
// only if the base page carries the alias script and the target exists
function htmlOf(p) {
  const n = p.replace(/\/+$/, '');
  for (const f of [`${n}/index.html`, `${n}.html`, p === '/' ? '/index.html' : null]) if (f && has(f)) return fs.readFileSync(dist + f, 'utf8');
  return '';
}
const aliasCache = new Map();
function aliases(b) {
  if (!aliasCache.has(b)) {
    let o = {};
    const m = htmlOf(b).match(/<script id="wp2cf-query-alias">[\s\S]*?\}\)\((\{[\s\S]*?\})\)<\/script>/);
    if (m) { try { o = obj(JSON.parse(m[1])); } catch {} }
    aliasCache.set(b, o);
  }
  return aliasCache.get(b);
}
const oldQueries = crawl.sample ? [] : [...Object.values(queries), ...(crawl.redirects ?? []).map((r) => r[0]).filter((f) => f.includes('?'))];
for (const from of new Set(oldQueries)) {
  oldSet.add(from);
  const i = from.indexOf('?');
  const [b, key] = i < 0 ? [from, ''] : [from.slice(0, i), from.slice(i + 1)];
  const t = aliases(b)[key] ?? null;
  if (!t || !served(t)) missingOld.push(from);
}

// internal links / assets in built HTML
const broken = new Map(), queryLinks = new Map();
const note = (m, t, f) => { const l = m.get(t) ?? []; if (l.length < 3) l.push(f); m.set(t, l); };
const NS = '[^"\'#?\\t\\n\\x0B\\f\\r ]'; // PCRE \s without /u = ASCII whitespace
const linkRe = new RegExp(`(?:href|src|data-src|poster)=["'](\\/(?!\\/)${NS}*)|srcset=["']([^"']+)["']|url\\((?:['"]?)(\\/(?!\\/)[^'")?#]+)`, 'g');
for (const f of Object.keys(files)) {
  if (!f.endsWith('.html')) continue;
  const html = fs.readFileSync(dist + f, 'utf8');
  const pageUrl = origin.replace(/\/+$/, '') + f.replace(/index\.html$/, '');
  for (const m of html.matchAll(/<a\s[^>]*?href=["']([^"']*\?[^"']*)["']/g)) {
    const q = queryPath(m[1].replaceAll('&amp;', '&'), pageUrl, hosts);
    if (!q) continue;
    const al = aliases(q.base)[q.key] ?? null;
    if (al && served(al)) continue;
    note(queryLinks, q.from, f);
  }
  for (const m of html.matchAll(linkRe)) {
    const targets = m[2]
      ? m[2].split(',').map((s) => s.trim().split(/\s+/)[0]).filter((s) => s.startsWith('/') && !s.startsWith('//'))
      : [(m[1] ?? '') || (m[3] ?? '')];
    for (let t of targets) {
      t = rawurldecode(t.replaceAll('&amp;', '&'));
      if (t === '' || served(t)) continue;
      note(broken, t, f);
    }
  }
}
// CSS url() references
for (const f of Object.keys(files)) {
  if (!f.endsWith('.css')) continue;
  const css = fs.readFileSync(dist + f, 'latin1');
  for (const m of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
    const u = m[1].trim();
    if (u.startsWith('data:') || /^(https?:)?\/\//.test(u) || u.startsWith('#')) continue;
    const t = normPath(u.startsWith('/') ? u : path.posix.dirname(f) + '/' + u).split(/[?#]/)[0];
    if (!served(t)) note(broken, t, f);
  }
}
const empty = Object.keys(files).filter((f) => files[f] === 0 && ASSET_EXT_RE.test(f)); // a 0-byte image/CSS/JS is a failed download
const big = Object.keys(files).filter((f) => files[f] > 25 * 1024 * 1024);
const index = readJson(`${ws.root}/migration/index.json`, []);
const formsPages = (Array.isArray(index) ? index : Object.values(index)).filter((i) => i.forms).map((i) => i.permalink);
missingOld = [...new Set(missingOld)];
const nFiles = Object.keys(files).length;
const sample = (m, n) => [...m].slice(0, n).map(([target, on]) => ({ target, on }));
const result = {
  oldUrls: oldSet.size, oldUrlsServed: oldSet.size - missingOld.length,
  coverage: oldSet.size ? Math.round(10000 * (oldSet.size - missingOld.length) / oldSet.size) / 100 : 0,
  missingOld: missingOld.slice(0, 200), goneOnOld: [...goneOnOld].slice(0, 100),
  crawlTruncated: crawl.truncated ?? 0,
  brokenInternal: broken.size, queryLinks: queryLinks.size,
  queryLinksSample: sample(queryLinks, 50),
  brokenSample: sample(broken, 100),
  emptyFiles: empty.slice(0, 100), distFiles: nFiles, fileLimitOk: nFiles <= 20000, filesOver25MB: big,
  assetsLeftOnOrigin: (assetsJson.problems ?? []).filter((p) => p.status === 'too-large').map((p) => p.path),
  pagesWithForms: formsPages.length, redirects: redirects.length,
};
writeJson(`${ws.root}/migration/verify.json`, result);
console.log(jsonEncode({ ...result, missingOld: result.missingOld.slice(0, 20), brokenSample: result.brokenSample.slice(0, 20) }, 4));
process.exit(missingOld.length || queryLinks.size || (a['strict-links'] && broken.size) || empty.length || (crawl.truncated ?? 0) || big.length || !result.fileLimitOk ? 1 : 0);
