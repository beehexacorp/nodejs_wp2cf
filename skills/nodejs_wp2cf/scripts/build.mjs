// Step 4 — static build (replaces Astro). Usage: node build.mjs --out <workspace> [--preview]
// content/pages/**/*.html + content/_data/*.json + public/  →  dist/ (what the Cloudflare Worker serves).
// Each page = original <head> fragments + SEO tags, the theme shell, the page body. Also sitemap.xml, feed.xml, 404.html.
import fs from 'node:fs';
import { cliArgs, fail, workspace, readJson, listFiles, parseFrontmatter, rrmdir, copyTree, writeFile, escHtml, escRe, encPath, logmsg, strcmp, realOr, jsonEncode } from '../lib/util.mjs';

const a = cliArgs();
const ws = workspace(realOr(a.out ?? '.'));
const preview = Boolean(a.preview) || process.env.PUBLIC_PREVIEW === '1';
const dist = `${ws.root}/dist`;
const site = readJson(`${ws.data}/site.json`) ?? fail('no content/_data/site.json — run export.mjs first');
const shells = asMap(readJson(`${ws.data}/shells.json`, {}));
const fragments = asMap(readJson(`${ws.data}/fragments.json`, {}));
function asMap(x) { return Array.isArray(x) ? {} : x; } // PHP writes an empty map as []

const items = [];
for (const rel of Object.keys(listFiles(`${ws.content}/pages`))) {
  if (!rel.endsWith('.html')) continue;
  const [fm, body] = parseFrontmatter(fs.readFileSync(`${ws.content}/pages${rel}`, 'utf8'));
  if (!fm.permalink) continue;
  items.push({ ...fm, body: body.replace(/\n+$/, '') });
}
items.sort((x, y) => strcmp(x.permalink, y.permalink));

// most used shell — for pages that have none (404, new pages). Ties: the first one seen (PHP arsort is stable)
const counts = new Map();
for (const i of items) if (i.shell) counts.set(i.shell, (counts.get(i.shell) ?? 0) + 1);
const top = [...counts].sort((x, y) => y[1] - x[1])[0];
const defaultShell = top ? shells[top[0]] : { before: '', after: '' };

/** Re-add WordPress "current menu item" state for this page (stripped so shells dedupe). */
function markCurrent(html, permalink) {
  const re = new RegExp('(<li[^>]*class=")([^"]*)("[^>]*>\\s*<a[^>]*href="' + escRe(permalink) + '")', 'g');
  return html.replace(re, (m, p1, p2, p3) => p1 + p2 + ' current-menu-item current_page_item' + p3.replace('<a', '<a aria-current="page"'));
}
const frag = (ids) => (ids ?? []).map((id) => fragments[id] ?? '').join('\n');
const attrEsc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function render(it, shellsMap, defShell) {
  const shell = it.fullBody ? { before: '', after: '' } : (it.shell && shellsMap[it.shell] ? shellsMap[it.shell] : defShell);
  const title = escHtml(it.title ?? '');
  const fill = (h) => markCurrent(h, it.permalink).replaceAll('<!--WP2CF-TITLE-->', title);
  const html = fill(shell.before) + it.body + fill(shell.after);
  // Old query URLs of this page (/blogs/?query-9-page=2, /?p=12): a static host serves this page for them, so send
  // the visitor to where that content lives now. Keys = content params only, sorted (see lib/util.mjs).
  let alias = '';
  if (it.queryAliases && Object.keys(it.queryAliases).length) {
    // PHP json_encode(…, JSON_UNESCAPED_SLASHES): non-ASCII as \uXXXX (not JSON_UNESCAPED_UNICODE)
    const json = JSON.stringify(it.queryAliases).replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    alias = '<script id="wp2cf-query-alias">(function(m){var q=location.search.slice(1).split(\'&\').filter(function(x){return /^(query-\\d+-page|paged|page|page_id|p|cat|tag|author|m|year|monthnum|day|cpage|e-page-[\\w-]+|product-page)=[\\w-]+$/.test(x)}).sort().join(\'&\');if(q&&m[q])location.replace(m[q]+location.hash)})(' + json + ')</script>';
  }
  const seo = it.seo ? it.seo : '<title>' + escHtml(it.title ?? site.name) + '</title>';
  return '<!doctype html>\n<html lang="' + attrEsc(it.lang ?? site.lang ?? 'en') + '">\n<head>\n<meta charset="utf-8" />\n'
    + (alias ? alias + '\n' : '') + (preview ? '<meta name="robots" content="noindex, nofollow" />\n' : '')
    + seo + '\n' + frag(it.head) + '\n</head>\n<body class="' + attrEsc(it.bodyClass ?? '') + '">\n'
    + html + '\n' + frag(it.foot) + '\n</body>\n</html>\n';
}

rrmdir(dist);
fs.mkdirSync(dist, { recursive: true });
copyTree(ws.public, dist); // uploads, theme/plugin assets, _redirects, _headers

for (const it of items) {
  const dir = it.permalink.replace(/^\/+|\/+$/g, '');
  writeFile(`${dist}/${dir === '' ? '' : dir + '/'}index.html`, render(it, shells, defaultShell));
}

// 404: reuse the head (theme CSS) of the homepage so it looks like the site
const home = items.find((i) => i.permalink === site.basePath) ?? items[0] ?? {};
const name = site.name;
writeFile(`${dist}/404.html`, render({
  permalink: '/404/', title: `404 – ${name}`, head: home.head ?? [], foot: home.foot ?? [], lang: home.lang ?? null, bodyClass: 'error404',
  seo: '<title>' + escHtml(`404 – ${name}`) + '</title><meta name="robots" content="noindex">',
  body: '<section class="error-404 not-found" style="padding:4rem 1rem;text-align:center"><h1 class="page-title">404</h1><p>Page not found.</p><p><a href="' + attrEsc(site.basePath) + '">← ' + escHtml(name) + '</a></p></section>',
}, shells, { before: '', after: '' }));

const absUrl = (p) => site.origin.replace(/\/+$/, '') + encPath(p);
// sitemap.xml: indexable, non-paginated, non-query pages
const urls = [];
for (const i of items) {
  if (/<meta[^>]+name=["']robots["'][^>]+noindex/i.test(i.seo ?? '') || i.queryOf || /\/page\/\d+\/?$/.test(i.permalink)) continue;
  const lm = i.modified ?? i.date ?? null;
  urls.push('<url><loc>' + escHtml(absUrl(i.permalink)) + '</loc>' + (lm ? '<lastmod>' + lm.slice(0, 10) + '</lastmod>' : '') + '</url>');
}
writeFile(`${dist}/sitemap.xml`, '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + urls.join('\n') + '\n</urlset>\n');
// feed.xml: 20 newest posts
const posts = items.filter((i) => (i.kind ?? '') === 'post' && i.date).sort((x, y) => strcmp(y.date, x.date));
const entries = posts.slice(0, 20).map((p) => {
  const l = absUrl(p.permalink);
  return '<item><title>' + escHtml(p.title ?? '') + `</title><link>${l}</link><guid>${l}</guid><pubDate>` + new Date(p.date).toUTCString() + '</pubDate><description>' + escHtml(p.excerpt ?? '') + '</description></item>';
});
writeFile(`${dist}/feed.xml`, '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>' + escHtml(site.name) + '</title><link>' + escHtml(site.origin.replace(/\/+$/, '') + site.basePath) + '</link><description>' + escHtml(site.description ?? '') + '</description>\n' + entries.join('\n') + '\n</channel></rss>\n');

if (preview) { try { fs.appendFileSync(`${dist}/_headers`, '\n/*\n  X-Robots-Tag: noindex, nofollow\n'); } catch { fail(`cannot write ${dist}/_headers (preview noindex header)`); } }
logmsg(`built ${items.length} pages → ${dist}` + (preview ? ' (preview, noindex)' : ''));
console.log(JSON.stringify({ pages: items.length, dist, preview }));
