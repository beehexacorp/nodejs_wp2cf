// Step 2 — export. Usage: node export.mjs --out <workspace> [--sample] [--max-pages 5000] [--concurrency 6] [--no-crawl]
// --sample: only 3 pages (homepage, one content page, one listing page) — a quick demo of the migrated site.
// REST metadata + crawl of every public URL. Each URL becomes content/pages/<path>.html = frontmatter (metadata,
// SEO head, shell + fragment ids) + the page's main content HTML. Theme chrome (header/sidebar/footer) is
// deduplicated into content/_data/shells.json, CSS/JS into fragments.json. Same-site assets go to public/.
import fs from 'node:fs';
import {
  cliArgs, fail, workspace, readJson, writeJson, writeFile, rrmdir, frontmatter, logmsg, httpJson, httpMany, bodyText,
  sitePath, queryPath, resolveUrl, relativize, hash36, escHtml, textOf, phpTrim, rawurldecode, encPath, strcmp, realOr, jsonEncode, WS,
} from '../lib/util.mjs';
import { Assets } from '../lib/assets.mjs';
import { dom, qs, qsa, attr, setAttr, removeAttr, matches, closest, remove, replaceWithComment, kids, ownText, outerHTML, innerHTML, textContent, attrsJson } from '../lib/dom.mjs';

const a = cliArgs();
if (!a.out) fail('usage: export.mjs --out <dir>', 2);
const ws = workspace(realOr(a.out));
const survey = readJson(ws.survey);
if (!survey) fail('run survey.mjs first');
if (survey.isWordPress === false) fail(`not a WordPress site (see ${ws.survey}) — wp2cf only migrates WordPress`, 3);
const MAX = parseInt(a['max-pages'] ?? 5000, 10) || 0;
const CONC = parseInt(a.concurrency ?? 6, 10) || 0;
if (MAX < 1 || CONC < 1) fail('--max-pages and --concurrency must be at least 1', 2);
const SAMPLE = Boolean(a.sample);
const origin = survey.origin;
const hosts = survey.hosts;
let inputUrl = survey.input.startsWith('http') ? survey.input : `https://${survey.input}`;
// example.com/blog redirecting to /blog/: the crawl root is /blog/, not / (only this case; a homepage that
// redirects elsewhere, e.g. / → /en/, keeps the root of the URL as typed)
{
  const pathOf = (u) => { const m = String(u ?? '').match(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i); return m ? m[1] : ''; };
  const typedPath = pathOf(inputUrl) || '/';
  if (!typedPath.endsWith('/') && pathOf(survey.homeUrl) === `${typedPath}/`) inputUrl = survey.homeUrl;
}
const basePath = (new URL(inputUrl).pathname || '/').replace(/[^/]*$/, '') || '/';
const assets = new Assets(origin, hosts, ws.public, 8, basePath);
const notNull = (x) => x !== null && x !== undefined && x !== '' && x !== false;

// ---------- 1. REST metadata ----------
const restUrl = (route, q = '') => {
  if (!survey.rest) return null;
  if (survey.rest.includes('rest_route=')) return `${origin}/?rest_route=${route}` + (q ? `&${q}` : '');
  return survey.rest.replace(/\/+$/, '') + route + (q ? `?${q}` : '');
};
const restAll = async (route, fields = null) => {
  const out = [];
  for (let page = 1; page < 1000; page++) {
    let d, h;
    try { [d, h] = await httpJson(restUrl(route, `per_page=100&page=${page}` + (fields ? `&_fields=${fields}` : ''))); }
    catch (e) { if (e.code === 400 || page > 1) break; logmsg(`REST ${route}: ${e.message}`); break; }
    out.push(...(Array.isArray(d) ? d : Object.values(d ?? {})));
    const pages = parseInt(h['x-wp-totalpages'] ?? 1, 10);
    if (page >= pages || !d || !Object.keys(d).length) break;
  }
  return out;
};
const restOne = async (route, q = '') => { try { const d = (await httpJson(restUrl(route, q)))[0]; return Array.isArray(d) ? d : (d ? Object.values(d) : []); } catch { return []; } };

const meta = new Map(); // path => REST record
const terms = { categories: [], tags: [], authors: [] };
const mediaById = new Map();
const itemFields = 'id,type,date,date_gmt,modified,modified_gmt,slug,status,link,title,excerpt,author,featured_media,categories,tags,parent,menu_order,template,comment_status';
const addMeta = (items, restBase) => { for (const it of items) { const p = it.link ? sitePath(it.link, origin, hosts) : null; if (p) meta.set(p, { ...it, rest_base: restBase }); } };
const addMedia = (list) => { for (const m of list) { mediaById.set(m.id, { src: sitePath(m.source_url, origin, hosts) ?? m.source_url, alt: m.alt_text ?? '' }); assets.collect(jsonEncode(m), origin); } };
if (survey.rest && !SAMPLE) {
  for (const t of survey.types) {
    const n = survey.counts[t.rest_base];
    if (!Number.isInteger(n) || n <= 0) continue;
    const items = await restAll(`/wp/v2/${t.rest_base}`, itemFields);
    logmsg(`REST ${t.rest_base}: ${items.length}`);
    addMeta(items, t.rest_base);
  }
  terms.categories = await restAll('/wp/v2/categories', 'id,name,slug,description,parent,count,link');
  terms.tags = await restAll('/wp/v2/tags', 'id,name,slug,description,count,link');
  terms.authors = await restAll('/wp/v2/users', 'id,name,slug,description,link');
  addMedia(await restAll('/wp/v2/media', 'id,source_url,alt_text,media_details')); // every generated size, so srcset/lightbox links keep working
  logmsg(`${terms.categories.length} categories, ${terms.tags.length} tags, ${terms.authors.length} authors, ${mediaById.size} media`);
} else if (survey.rest) {
  addMeta(await restOne('/wp/v2/posts', `per_page=2&_fields=${itemFields}`), 'posts');
  if (!meta.size) addMeta((await restOne('/wp/v2/pages', `per_page=5&_fields=${itemFields}`)).filter((x) => sitePath(x.link, origin, hosts) !== basePath).slice(0, 2), 'pages');
  terms.categories = (await restOne('/wp/v2/categories', 'per_page=100&orderby=count&order=desc&_fields=id,name,slug,description,parent,count,link')).filter((c) => (c.count ?? 0) > 0);
  const ids = (k) => { const v = new Set(); for (const m of meta.values()) for (const x of [].concat(m[k] ?? [])) if (x) v.add(x); return [...v].join(','); };
  if (ids('tags')) terms.tags = await restOne('/wp/v2/tags', `include=${ids('tags')}&_fields=id,name,slug,description,count,link`);
  if (ids('author')) terms.authors = await restOne('/wp/v2/users', `include=${ids('author')}&_fields=id,name,slug,description,link`);
  if (ids('featured_media')) addMedia(await restOne('/wp/v2/media', `include=${ids('featured_media')}&_fields=id,source_url,alt_text,media_details`));
}

// ---------- 2. Crawl (raw HTML kept in migration/raw → rerun later steps with --no-crawl) ----------
const crawlFile = `${ws.root}/migration/crawl.json`;
let crawl = a['no-crawl'] ? readJson(crawlFile) : null;
if (crawl && Array.isArray(crawl.pages)) crawl.pages = {}; // PHP writes an empty map as []
if (!crawl) {
  const SKIP = /^\/(wp-admin|wp-login\.php|wp-json|xmlrpc\.php|wp-cron\.php|wp-signup\.php|wp-activate\.php|cgi-bin)|\/(feed|trackback)\/?$|\/amp\/?$/;
  let queue = []; const seen = new Set(); let truncated = 0; const queries = {};
  const enqueue = (p) => {
    if (!p || seen.has(p)) return;
    if (!p.startsWith(basePath) || SKIP.test(p) || assets.isAsset(p)) return;
    if (seen.size >= MAX) { truncated++; return; }
    seen.add(p); queue.push(p);
  };
  // query-string URLs that select content (?query-9-page=2, ?paged=2, ?page_id=5 …): crawled at their original
  // URL, stored under a static path (queries: static path => old URL)
  const enqueueQuery = (q) => {
    if (!q || seen.has(q.to) || !q.base.startsWith(basePath) || SKIP.test(q.base)) return;
    queries[q.to] = q.from;
    enqueue(q.to);
  };
  crawl = { pages: {}, queries: {}, aliases: {}, redirects: [], failures: [] };
  if (SAMPLE) {
    // targets = homepage + one content page + one listing page; references = one more page of the same
    // templates, fetched only so the theme shell can be found by diffing (they are not exported)
    const isListing = (p) => /\/(category|tag|author)\/|\/page\/\d+\/?$/.test(p);
    const content = [...meta.keys()].filter((p) => p !== basePath);
    const fromSitemap = (survey.sitemapPaths ?? []).filter((p) => p !== basePath && p.startsWith(basePath));
    const contentPicks = (content.length ? content : fromSitemap.filter((p) => !isListing(p))).slice(0, 2);
    const catLinks = terms.categories.map((c) => sitePath(c.link, origin, hosts)).filter(notNull);
    const listingPicks = (catLinks.length ? catLinks : fromSitemap.filter(isListing)).slice(0, 2);
    if (!listingPicks.length && content.length) listingPicks.push(`${basePath}page/2/`);
    crawl.sample = { targets: [basePath, contentPicks[0], listingPicks[0]].filter(notNull), references: [contentPicks[1], listingPicks[1]].filter(notNull) };
    logmsg(`sample: ${crawl.sample.targets.join(' , ')} (refs: ${crawl.sample.references.join(' , ') || 'none'})`);
    for (const p of [...crawl.sample.targets, ...crawl.sample.references]) enqueue(p);
  } else {
    enqueue(basePath);
    for (const p of meta.keys()) enqueue(p);
    for (const p of survey.sitemapPaths ?? []) enqueue(p);
    for (const u of survey.sitemapQueries ?? []) enqueueQuery(queryPath(u, origin, hosts));
    for (const t of [...terms.categories, ...terms.tags, ...terms.authors]) enqueue(sitePath(t.link, origin, hosts));
  }
  fs.mkdirSync(ws.raw, { recursive: true });
  let done = 0;
  while (queue.length) {
    const batch = queue; queue = [];
    for (let i = 0; i < batch.length; i += 60) {
      const chunk = batch.slice(i, i + 60);
      const urls = {};
      for (const p of chunk) { const old = queries[p] ?? p; const qi = old.indexOf('?'); urls[p] = origin + encPath(qi < 0 ? old : old.slice(0, qi)) + (qi < 0 ? '' : old.slice(qi)); }
      const res = await httpMany(urls, CONC, 3);
      for (const p of chunk) {
        const r = res[p], old = queries[p] ?? p, url = urls[p];
        if (r.status === 0) { crawl.failures.push([old, 'error']); continue; }
        const finalPath = sitePath(r.url, origin, hosts);
        const finalQ = queryPath(r.url, origin, hosts);
        const finalOld = finalQ ? finalQ.from : finalPath;
        if (finalOld !== old) { // e.g. ?p=12 → /hello-world/ on a site with pretty permalinks
          crawl.redirects.push([old, finalOld || r.url, 301]);
          if (finalQ) enqueueQuery(finalQ); else enqueue(finalPath);
          continue;
        }
        if (!r.ok) { crawl.failures.push([old, r.status]); continue; }
        if (!(r.headers['content-type'] ?? '').includes('text/html')) continue;
        const file = hash36(p) + '.html';
        writeFile(`${ws.raw}/${file}`, r.body);
        crawl.pages[p] = file;
        if (!SAMPLE) {
          const html = bodyText(r);
          for (const mm of html.matchAll(/(?:href|src)=["']([^"'#]+)[^"']*["']/g)) { // links + iframes (WP post embeds)
            const raw = mm[1].replaceAll('&amp;', '&');
            if (!raw.includes('?')) enqueue(sitePath(raw, url, hosts));
            else { const q = queryPath(raw, url, hosts); if (q) enqueueQuery(q); else enqueue(sitePath(raw, url, hosts)); }
          }
        }
        if (++done % 50 === 0) logmsg(`crawled ${done}, queued ${queue.length}, seen ${seen.size}`);
      }
    }
  }
  // a query the old site ignored (same main content as its base page) is not a page of its own: keep it as an
  // alias of the base page — a static host serves the base page for it anyway
  const mainText = (file) => {
    const d = dom(fs.readFileSync(`${ws.raw}/${file}`, 'utf8'));
    for (const n of qsa(d, 'script, style, noscript, form')) remove(n);
    // text plus image/link/embed targets (query strings dropped), so a page 2 with other images but the same
    // captions is not mistaken for page 1
    const refs = [];
    for (const n of qsa(d, 'img[src], img[data-src], source[srcset], a[href], iframe[src], video[src]'))
      for (const k of ['src', 'data-src', 'srcset', 'href']) if (attr(n, k) !== null) refs.push(attr(n, k).replace(/\?[^\s,]*/g, ''));
    refs.sort(strcmp);
    return (d.body ? textContent(d.body) : '').replace(/\s+/gu, ' ').trim() + '\n' + [...new Set(refs)].join('\n');
  };
  for (const [to, from] of Object.entries(queries)) {
    const b = from.split('?')[0];
    if (!crawl.pages[to]) continue;
    if (crawl.pages[b] && mainText(crawl.pages[to]) === mainText(crawl.pages[b])) {
      crawl.aliases[from] = b; delete crawl.pages[to]; delete queries[to];
    }
  }
  for (const to of Object.keys(queries)) if (!crawl.pages[to]) delete queries[to];
  crawl.queries = queries;
  crawl.truncated = truncated;
  if (truncated) logmsg(`WARNING: crawl stopped at --max-pages ${MAX}: ${truncated} more URLs were found and NOT exported — rerun with a higher --max-pages`);
  writeJson(crawlFile, crawl);
}
for (const k of ['pages', 'queries', 'aliases']) if (Array.isArray(crawl[k]) || !crawl[k]) crawl[k] = {}; // PHP writes empty maps as []
const pagePaths = Object.keys(crawl.pages);
logmsg(`crawl: ${pagePaths.length} pages (${Object.keys(crawl.queries).length} from query URLs), ${crawl.redirects.length} redirects, ${crawl.failures.length} failures`);

// ---------- 3. Split every page into: head/foot fragments, theme shell, editable content ----------
const shells = new Map(), fragments = new Map();
const DROP_SCRIPT = /wp-emoji|emoji-release|comment-reply|contact-form-7|wpcf7|recaptcha|grecaptcha|hcaptcha|turnstile|admin-bar|stats\.wp\.com|akismet|wpforms|gravityforms|gform|ninja-forms|fluentform|wp-api-fetch|wp\.apiFetch\.nonce|wpApiSettings|speculationrules|jetpack-stats|_stq\b/i;
const NAV_STATE = /\b(current-menu-item|current_page_item|current-menu-ancestor|current-menu-parent|current_page_parent|current_page_ancestor|current-cat|current-post-ancestor)\b/g;
const SEO_SEL = 'head title, head meta[name=description], head meta[name=robots], head meta[name^="twitter:"], head meta[property^="og:"], head meta[property^="article:"], head link[rel=canonical], head link[rel=alternate][hreflang], head link[rel=prev], head link[rel=next], script[type="application/ld+json"]';
const HEAD_KEEP = 'link[rel=stylesheet], link[rel=preload], link[rel=preconnect], link[rel=dns-prefetch], link[rel=icon], link[rel="shortcut icon"], link[rel=apple-touch-icon], link[rel=modulepreload], style, script, noscript, meta[name=viewport], meta[name=theme-color], meta[name="google-site-verification"], meta[name="facebook-domain-verification"]';
const STRIP_SEL = '#wpadminbar, link[rel=EditURI], link[rel=wlwmanifest], link[rel=pingback], link[rel=shortlink], link[rel="https://api.w.org/"], link[rel=profile], meta[name=generator], link[type="application/json+oembed"], link[type="text/xml+oembed"], link[rel=alternate][type="application/rss+xml"], link[rel=alternate][type="application/atom+xml"]';

// query-string URLs → where they live on the static site (own page, base page, or redirect target)
const queryOld = crawl.queries;
const queryTarget = {};
for (const [to, from] of Object.entries(queryOld)) queryTarget[from] = to;
for (const [from, b] of Object.entries(crawl.aliases)) queryTarget[from] = b;
for (const [from, to] of crawl.redirects) if (from.includes('?') && String(to).startsWith('/')) queryTarget[from] = to;
const resolveQuery = (from) => { let t = queryTarget[from] ?? null; if (t && t.includes('?')) t = queryTarget[t] ?? null; return t && !t.includes('?') ? t : null; };
// The parser runs with scripting OFF (same as PHP's Dom\HTMLDocument), so a <noscript> in <head> that holds an <img>
// ends the head early and every later <link>/<style> lands in <body>. Each <noscript> is therefore swapped for an inert
// <template> placeholder before parsing and restored when writing. Do not remove this.
const noscripts = new Map();
const hideNoscript = (html) => html.replace(/(<script\b[\s\S]*?<\/script>)|(<noscript\b[^>]*>[\s\S]*?<\/noscript>)/gi, (m, s, n) => {
  if (s !== undefined) return s;
  const id = hash36(n);
  noscripts.set(id, n);
  return `<template data-wp2cf-ns="${id}"></template>`;
});
const restoreNoscript = (html) => {
  if (html.includes(' space="')) html = html.replace(/(<(?:svg|text|tspan|style|script|pre)\b[^>]*?)\sspace="(preserve|default)"/gi, '$1 xml:space="$2"');
  if (!html.includes('data-wp2cf-ns=')) return html;
  return html.replace(/<template data-wp2cf-ns="([a-z0-9]+)"><\/template>/g, (m, id) => noscripts.get(id) ?? '');
};
const rawCache = new Map();
const readRaw = (p) => { if (!rawCache.has(p)) rawCache.set(p, hideNoscript(fs.readFileSync(`${ws.raw}/${crawl.pages[p]}`, 'utf8'))); return rawCache.get(p); };

const frag = (html) => {
  const h = relativize(restoreNoscript(html), hosts).trim();
  if (h === '') return null;
  const id = hash36(h);
  if (!fragments.has(id)) fragments.set(id, h);
  assets.collect(h);
  return id;
};

/** Parse + clean one page; pull SEO tags and CSS/JS out of the DOM. Deterministic (same input → same DOM). */
const prepare = (p) => {
  const doc = dom(readRaw(p));
  for (const n of qsa(doc, STRIP_SEL)) remove(n);
  const forms = [];
  for (const f of qsa(doc, 'form')) {
    const kind = (matches(f, '.search-form, [role=search]') || qsa(f, 'input[name=s]').length) ? 'search' : (matches(f, '.comment-form, #commentform') ? 'comment' : 'form');
    if (kind === 'comment') { remove(closest(f, '#respond, .comment-respond') ?? f); continue; }
    if (kind !== 'search') for (const h of qsa(f, 'input[type=hidden]')) remove(h); // nonces/post ids: useless statically, break dedupe
    forms.push(kind + ':' + (attr(f, 'id') || attr(f, 'class') || attr(f, 'action') || '').slice(0, 60));
    setAttr(f, 'data-wp2cf-form', kind);
  }
  // links like ?query-9-page=2 would serve the base page on a static host → point them at the exported page
  const pageUrl = origin + encPath((queryOld[p] ?? p).split('?')[0]);
  for (const el of qsa(doc, 'a[href*="?"]')) {
    const href = attr(el, 'href');
    const q = queryPath(href.replaceAll('&amp;', '&'), pageUrl, hosts);
    const t = q ? resolveQuery(q.from) : null;
    if (t) { const r = resolveUrl(href, pageUrl); setAttr(el, 'href', t + (r && r.fragment !== undefined ? '#' + r.fragment : '')); }
  }
  for (const n of qsa(doc, '[data-nonce], [data-wp-nonce]')) { removeAttr(n, 'data-nonce'); removeAttr(n, 'data-wp-nonce'); }
  const seoEls = qsa(doc, SEO_SEL);
  const seo = seoEls.map(outerHTML).join('\n');
  const titleEl = qs(doc, 'head title');
  const title = phpTrim(titleEl ? textContent(titleEl) : '');
  for (const n of seoEls) remove(n);
  // drop by src (external) or by id + opening code (inline) — never by a word buried in a config object
  // (e.g. a theme's settings JSON mentioning "recaptcha" must survive, the theme JS needs it)
  const keep = (el) => {
    if (el.name === 'script') {
      const src = attr(el, 'src');
      if (DROP_SCRIPT.test(src || ((attr(el, 'id') ?? '') + ' ' + phpSubstr(textContent(el), 300)))) return null;
    }
    return frag(outerHTML(el));
  };
  const head = [];
  if (doc.head) for (const c of kids(doc.head)) if (matches(c, HEAD_KEEP)) { const id = keep(c); if (id) head.push(id); }
  // scripts/styles in <body> become foot fragments (order kept); removed from the DOM so shells stay clean
  const foot = [];
  for (const el of qsa(doc, 'body script, body style, body link[rel=stylesheet]')) {
    if (matches(el, 'script[type="application/ld+json"]')) continue;
    const id = keep(el); if (id) foot.push(id);
    remove(el);
  }
  const m = meta.get(p);
  const h1 = qs(doc, 'h1');
  const pageTitle = (m ? textOf(m.title?.rendered ?? '') : '') || phpTrim(h1 ? textContent(h1) : '');
  return { doc, seo, title, head, foot, forms, pageTitle,
    bodyClass: phpTrim((attr(doc.body, 'class') ?? '').replace(new RegExp(WS + '+', 'g'), ' ')), lang: attr(doc.documentElement, 'lang') || null };
};
/** PHP substr($s, 0, n) counts bytes; cut on bytes, keep the string valid enough for a regex test */
function phpSubstr(s, n) { const b = Buffer.from(s); return b.length <= n ? s : b.subarray(0, n).toString('latin1'); }

/** Remove page-specific noise so the same theme chrome hashes the same on every page. */
const normCache = new Map();
const normalize = (html, title) => {
  let out = relativize(html, hosts);
  out = out.replace(NAV_STATE, '');
  out = out.replace(new RegExp(WS + '+aria-current="page"', 'g'), '');
  out = out.replace(/class="([^"]*)"/g, (m, c) => 'class="' + phpTrim(c.replace(new RegExp(WS + '+', 'g'), ' ')) + '"');
  out = out.replace(/\b(postid|page-id|post|term|category-id|tag-id|author-id)-\d+\b/g, '$1-0');
  if (title && [...title].length > 3) {
    const v1 = (s) => s.replaceAll("'", '&#8217;').replaceAll('–', '&#8211;');
    const vs = [...new Set([title, escHtml(title), escHtml(title).replaceAll('"', '&quot;'), v1(title), v1(escHtml(title))])];
    for (const v of vs) out = out.replaceAll(`>${v}<`, '><!--WP2CF-TITLE--><');
  }
  return out;
};

/** Element signature used to align children across pages: tag#id.firstClass (numbers normalized). */
const sig = (e) => {
  const cls = phpTrim(attr(e, 'class') ?? '').split(new RegExp(WS + '+'))[0] ?? '';
  return e.name + '#' + (attr(e, 'id') ?? '').replace(/\d+/g, '0') + '.' + cls.replace(/\d+/g, '0');
};
/** Path step = [signature, nth child with that signature] — robust to extra/missing siblings. */
const step = (e) => { const s = sig(e); let n = 0; for (const c of kids(e.parent)) { if (c === e) break; if (sig(c) === s) n++; } return [s, n]; };
/** LCS alignment of two child lists by signature → matched index pairs. */
function alignKids(ca, cb) {
  const A = ca.map(sig), B = cb.map(sig), na = A.length, nb = B.length;
  const L = Array.from({ length: na + 1 }, () => new Int32Array(nb + 1));
  for (let i = na - 1; i >= 0; i--) for (let j = nb - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const pairs = [];
  for (let i = 0, j = 0; i < na && j < nb;) {
    if (A[i] === B[j]) { pairs.push([i, j]); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
  }
  return pairs;
}
const ownTextN = (e) => phpTrim(ownText(e).replace(new RegExp(WS + '+', 'g'), ' '));
/** Paths (from <body>, in signature steps) where two pages differ. Unmatched extra siblings are ignored (they
 *  just produce a shell variant); a node with no alignable children counts as one difference. */
const diffPaths = (A, a, B, b, pth, out) => {
  const html = (e) => (e.name === 'body' ? innerHTML(e) : outerHTML(e));
  if (normalize(html(a), A.pageTitle) === normalize(html(b), B.pageTitle)) return;
  const top = pth.length === 0; // <body>: its class is stored per page, so don't let it count as a difference
  if (!top && (ownTextN(a) !== ownTextN(b) || normalize(attrsJson(a), A.pageTitle) !== normalize(attrsJson(b), B.pageTitle))) { out.push(pth); return; }
  const ca = kids(a), cb = kids(b);
  const pairs = alignKids(ca, cb);
  if (!pairs.length) { out.push(pth); return; }
  if (!top && pairs.length < Math.max(ca.length, cb.length) / 2) { out.push(pth); return; } // most children unmatched: page-specific
  for (const [i, j] of pairs) diffPaths(A, ca[i], B, cb[j], [...pth, step(ca[i])], out);
};
const sameStep = (x, y) => x[0] === y[0] && x[1] === y[1];
const lca = (paths) => {
  let acc = paths[0];
  for (const p of paths.slice(1)) { let i = 0; while (i < acc.length && i < p.length && sameStep(acc[i], p[i])) i++; acc = acc.slice(0, i); }
  return acc;
};
const mainFallback = (d) => {
  for (const sel of ['main', '[role=main]', '#main', '#primary', '.site-main', '#content', '.content-area']) {
    const el = qs(d, sel);
    if (el && !closest(el, 'header, footer, nav')) return el;
  }
  return d.body;
};
const nodeAt = (d, pth) => {
  let cur = d.body;
  for (const [s, n] of pth) { cur = kids(cur).filter((x) => sig(x) === s)[n] ?? null; if (!cur) return null; }
  return cur;
};

// group pages by template, find the content root of each template by diffing 3 spread-out samples
const TEMPLATE_CLASS = /^(home|blog|archive|category|tag|author|date|search|single|page|attachment|error404|single-[a-z-]+|page-template[\w-]*|post-type-archive[\w-]*|[\w-]*sidebar[\w-]*|elementor-template[\w-]*|elementor-page|wp-custom-logo|wp-embed-responsive)$/;
const templateKey = (cls) => cls.split(' ').filter((x) => TEMPLATE_CLASS.test(x)).sort(strcmp).join(' ');
const groups = new Map();
for (const p of pagePaths) {
  const m = readRaw(p).match(/<body[^>]*class=["']([^"']*)["']/);
  const k = templateKey(phpTrim((m?.[1] ?? '').replace(new RegExp(WS + '+', 'g'), ' ')));
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(p);
}
const rootPath = new Map();
for (const [k, ps] of groups) {
  if (ps.length < 2) { rootPath.set(k, null); continue; }
  const picks = [...new Set([ps[0], ps[Math.floor(ps.length / 2)], ps[ps.length - 1]])];
  const S = picks.map(prepare);
  const diffs = [];
  for (let i = 1; i < S.length; i++) diffPaths(S[0], S[0].doc.body, S[i], S[i].doc.body, [], diffs);
  rootPath.set(k, diffs.length ? lca(diffs) : null); if (process.env.WP2CF_DEBUG) process.stderr.write('DBG ' + JSON.stringify([k, picks, S.map((x) => x.pageTitle), diffs]) + '\n');
}

// URL a page had on the old site (base for its relative asset references)
const urlOfPage = (p) => origin + encPath((queryOld[p] ?? p).split('?')[0]);
const refs = new Set(crawl.sample?.references ?? []);
const pages = new Map();
for (const [k, ps] of groups) {
  for (const p of ps) {
    if (refs.has(p)) continue; // sample references only helped find the shell
    const P = prepare(p);
    const doc = P.doc;
    const rp = rootPath.get(k);
    let node = rp && rp.length ? nodeAt(doc, rp) : null; // PHP: an empty path is falsy too
    if (!node) node = mainFallback(doc);
    let shellId = null, body;
    if (node === doc.body) {
      body = innerHTML(doc.body);
    } else {
      body = outerHTML(node);
      replaceWithComment(node, 'WP2CF-CONTENT');
      const n = normalize(innerHTML(doc.body), P.pageTitle);
      const i = n.indexOf('<!--WP2CF-CONTENT-->');
      const before = i < 0 ? n : n.slice(0, i), after = i < 0 ? '' : n.slice(i + '<!--WP2CF-CONTENT-->'.length);
      shellId = hash36(before + after);
      if (!shells.has(shellId)) { shells.set(shellId, { before, after, sample: p }); assets.collect(before + after, urlOfPage(p)); }
    }
    body = relativize(body, hosts);
    assets.collect(body, urlOfPage(p));
    delete P.doc;
    pages.set(p, { ...P, body, shellId });
  }
}

// ---------- 4. Write content ----------
rrmdir(`${ws.content}/pages`);
// sample: links to pages that were not migrated go to the live site, so the demo has no dead links
const migrated = new Set([...pages.keys()].map((p) => p.replace(/\/+$/, '') || '/'));
const toOrigin = (html) => {
  if (!crawl.sample) return html;
  return html.replace(/(href=["'])(\/(?!\/)[^"'#?]*)/g, (m, pre, path) => {
    const d = rawurldecode(path);
    return assets.isAsset(d) || migrated.has(d.replace(/\/+$/, '') || '/') ? m : pre + origin + path;
  });
};
for (const sh of shells.values()) { sh.before = toOrigin(restoreNoscript(sh.before)); sh.after = toOrigin(restoreNoscript(sh.after)); }
for (const c of pages.values()) { c.body = toOrigin(restoreNoscript(c.body)); c.seo = restoreNoscript(c.seo); }
for (const sh of shells.values()) assets.collect(sh.before + sh.after, urlOfPage(sh.sample ?? '/')); // noscript contents (e.g. <img> fallbacks) were hidden while collecting
for (const [p, c] of pages) assets.collect(c.body, urlOfPage(p));
const byId = (list, k) => new Map(list.map((x) => [x.id, x[k]]));
const catById = byId(terms.categories, 'slug'), tagById = byId(terms.tags, 'slug'), userById = byId(terms.authors, 'slug');
// one file per page; build reads the permalink from the frontmatter, so a colliding name (/ and /index/, /a and /a/)
// just gets a suffix instead of overwriting the other page
const usedFiles = new Set();
const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase()); // PHP strtolower is ASCII-only
const fileFor = (p) => {
  const name = p.replace(/^\/+|\/+$/g, '') || 'index';
  let tryName = name;
  for (let n = 2; usedFiles.has(asciiLower(tryName)); n++) tryName = `${name}~${n}`;
  usedFiles.add(asciiLower(tryName));
  return `${ws.content}/pages/${tryName}.html`;
};
const kindOf = (cls) => {
  const h = (w) => new RegExp(`\\b${w}\\b`).test(cls);
  return h('single-post') ? 'post' : (h('page') && !h('archive') && !h('blog') ? 'page'
    : (h('category') ? 'category' : (h('tag') ? 'tag' : (h('author') ? 'author' : (h('date') ? 'date' : (h('home') || h('blog') ? 'home' : (h('archive') ? 'archive' : (h('single') ? 'single' : 'other'))))))));
};
// per base page: old query string -> new location (build.mjs sends visitors of the old URL there)
const aliasesByBase = {};
for (const from of Object.keys(queryTarget)) {
  const qi = from.indexOf('?');
  const b = qi < 0 ? from : from.slice(0, qi), key = qi < 0 ? '' : from.slice(qi + 1);
  const t = resolveQuery(from);
  if (t && t !== b) (aliasesByBase[b] ??= {})[key] = t;
}
const nz = (v) => (v ? v : null); // PHP `?: null`
const index = [];
for (const [p, c] of pages) {
  const m = meta.get(p) ?? null;
  const fm = {
    permalink: p,
    kind: m ? m.type : kindOf(c.bodyClass),
    title: c.pageTitle || c.title,
    id: m?.id ?? null,
    date: m?.date_gmt ? m.date_gmt + 'Z' : null,
    modified: m?.modified_gmt ? m.modified_gmt + 'Z' : null,
    author: m?.author ? (userById.get(m.author) ?? null) : null,
    categories: m?.categories?.length ? m.categories.map((i) => catById.get(i)).filter(notNull) : null,
    tags: m?.tags?.length ? m.tags.map((i) => tagById.get(i)).filter(notNull) : null,
    excerpt: m?.excerpt ? [...textOf(m.excerpt.rendered ?? '')].slice(0, 400).join('') : null,
    featuredImage: m?.featured_media ? (mediaById.get(m.featured_media)?.src ?? null) : null,
    parent: nz(m?.parent ?? null),
    menuOrder: nz(m?.menu_order ?? null),
    forms: c.forms.length ? c.forms : null,
    queryOf: queryOld[p] ?? null, // this page was /base/?query on the old site
    queryAliases: aliasesByBase[p] ?? null,
    lang: c.lang,
    bodyClass: c.bodyClass,
    shell: c.shellId,
    fullBody: c.shellId === null ? true : null, // whole <body> exported (theme chrome included): build adds no shell
    head: c.head, foot: c.foot,
    seo: c.seo || null, // raw: absolute URLs stay valid after DNS cutover
  };
  // PHP keeps a key whose value is null out of the frontmatter, and writes [] for an empty list
  if (fm.categories && !fm.categories.length) fm.categories = [];
  writeFile(fileFor(p), frontmatter(fm, c.body));
  index.push({ permalink: p, kind: fm.kind, title: fm.title, date: fm.date, forms: c.forms.length, shell: fm.shell });
}
const mapObj = (m) => Object.fromEntries(m);
writeJson(`${ws.data}/shells.json`, mapObj(shells));
writeJson(`${ws.data}/fragments.json`, mapObj(fragments));
writeJson(`${ws.data}/taxonomies.json`, terms);
writeJson(`${ws.data}/site.json`, { name: survey.name, description: survey.description, origin, lang: survey.lang, basePath, exportedAt: new Date().toISOString().replace(/\.\d+Z$/, '+00:00') });
index.sort((x, y) => strcmp(x.permalink, y.permalink));
writeJson(`${ws.root}/migration/index.json`, index);
writeJson(`${ws.root}/migration/redirects.json`, crawl.redirects);
writeJson(`${ws.root}/migration/failures.json`, crawl.failures);

// ---------- 5. Assets ----------
logmsg(`downloading assets (${assets.queue.size} queued)…`);
await assets.flush();
writeJson(`${ws.root}/migration/assets.json`, { summary: assets.summary(), problems: assets.problems() });
const kinds = {};
for (const i of index) kinds[i.kind] = (kinds[i.kind] ?? 0) + 1;
const result = {
  pages: pages.size, kinds, templates: groups.size,
  shells: shells.size, fragments: fragments.size,
  redirects: crawl.redirects.length, failures: crawl.failures.length,
  queryPages: Object.keys(queryOld).filter((p) => pages.has(p)).length,
  crawlTruncated: crawl.truncated ?? 0,
  restItemsNotCrawled: crawl.sample ? 0 : [...meta.keys()].filter((p) => !pages.has(p)).length,
  sample: crawl.sample?.targets ?? null,
  assets: assets.summary(), pagesWithForms: index.filter((i) => i.forms).length,
};
writeJson(`${ws.root}/migration/export.json`, result);
console.log(jsonEncode(result, 4));
