// Step 1 — survey a public WordPress site. Usage: node survey.mjs <url> --out <workspace>
// Writes migration/survey.json: REST availability, counts, post types, permalinks, theme/plugins, sitemaps, risks.
import { cliArgs, fail, workspace, httpGet, httpJson, bodyText, siteHosts, sitePath, queryPath, writeJson, logmsg, phpTrim, strcmp, jsonEncode } from '../lib/util.mjs';
import { dom, qs, qsa, attr, textContent } from '../lib/dom.mjs';

const a = cliArgs();
const input = a._[0];
if (!input || !a.out) fail('usage: survey.mjs <url> --out <dir>', 2);
const ws = workspace(a.out);

const home = await httpGet(input.startsWith('http') ? input : `https://${input}`, { tries: 2 });
if (home.status === 0) fail(`homepage unreachable: ${home.error}`);
if (!home.ok) fail(`homepage HTTP ${home.status}`);
const origin = new URL(home.url).origin; // after redirects
const hosts = siteHosts(origin);
const html = bodyText(home);
const doc = dom(html);

const apiLink = attr(qs(doc, 'link[rel="https://api.w.org/"]'), 'href');
let rest = null, restRoot = null;
for (const c of [apiLink, `${origin}/wp-json/`, `${origin}/?rest_route=/`].filter(Boolean)) {
  try { const [d] = await httpJson(c); if (d && typeof d === 'object' && 'namespaces' in d) { rest = c; restRoot = d; break; } } catch {}
}
// ---------- Is this WordPress? Checked before anything else; a non-WordPress site stops here ----------
// exit codes: 0 = WordPress, surveyed · 3 = not WordPress (report printed, nothing else done) · 1 = homepage unreachable
const wpCheck = (() => {
  const h = home.headers;
  const gen = String(attr(qs(doc, 'meta[name=generator]'), 'content') ?? '');
  const sameSite = (re) => { // asset paths on this site (not hotlinked)
    for (const m of html.matchAll(new RegExp(`(?:src|href)=["']([^"']*${re}[^"']*)["']`, 'gi'))) if (sitePath(m[1], origin, hosts) !== null) return true;
    return false;
  };
  const signals = [
    // strong: any one of these is enough
    ['WordPress REST API (wp/v2) answers', 'strong', rest !== null && (restRoot?.namespaces ?? []).includes('wp/v2')],
    ['<meta name="generator"> says WordPress', 'strong', /^WordPress\b/i.test(gen)],
    ['REST discovery link (rel="https://api.w.org/") in HTML or Link header', 'strong', apiLink !== null || (h.link ?? '').includes('api.w.org')],
    // medium: two are needed
    ['/wp-content/ assets served from this site', 'medium', sameSite('/wp-content/')],
    ['/wp-includes/ assets served from this site', 'medium', sameSite('/wp-includes/')],
    ['RSD / xmlrpc.php link or X-Pingback header', 'medium', /xmlrpc\.php/i.test(html) || 'x-pingback' in h],
    ['WordPress emoji / block library scripts', 'medium', /wp-emoji-release|wp-block-library|wpemojiSettings/.test(html)],
  ];
  const strong = signals.filter((x) => x[1] === 'strong' && x[2]);
  const medium = signals.filter((x) => x[1] === 'medium' && x[2]);
  const isWp = strong.length > 0 || medium.length >= 2;
  // what else it may be (markers only, for the report)
  const hints = [];
  for (const [name, re] of Object.entries({
    Shopify: /cdn\.shopify\.com|Shopify\.theme/, Wix: /static\.wixstatic\.com|wix-code/, Squarespace: /static1\.squarespace\.com|Squarespace/,
    Webflow: /data-wf-site|webflow\.js|assets\.website-files\.com/, Drupal: /\/sites\/default\/files\/|Drupal\.settings|drupal\.js/,
    Joomla: /\/media\/jui\/|\/media\/system\/js\/|content="Joomla/, Ghost: /ghost-(?:url|portal)|content="Ghost/, 'Next.js': /__NEXT_DATA__|\/_next\/static\//,
    Nuxt: /__NUXT__|\/_nuxt\//, Gatsby: /___gatsby/, Astro: /\/_astro\//, Hugo: /content="Hugo/, Jekyll: /content="Jekyll/,
    Magento: /\/static\/version\d+\/frontend\/|mage\/cookies|"Magento_\w+\/js\//, PrestaShop: /var prestashop\b|\/modules\/ps_\w+\//, 'HubSpot CMS': /\/_hcms\/|hubspotusercontent|hs-sites\.com/, Framer: /framerusercontent\.com/,
  })) if (re.test(html)) hints.push(name);
  if (gen !== '' && !/^WordPress\b/i.test(gen)) hints.unshift(`generator: ${gen}`);
  return {
    isWordPress: isWp,
    rule: 'WordPress if at least 1 strong signal or 2 medium signals',
    signals: signals.map((x) => ({ signal: x[0], weight: x[1], found: x[2] })),
    otherPlatformHints: [...new Set(hints)],
    server: h.server ?? null, poweredBy: h['x-powered-by'] ?? null,
    finalUrl: home.url, status: home.status,
  };
})();
if (wpCheck.isWordPress) logmsg('WordPress detected: ' + wpCheck.signals.filter((x) => x.found).map((x) => x.signal).join('; '));
else {
  writeJson(ws.survey, { input, homeUrl: home.url, origin, surveyedAt: new Date().toISOString().replace(/\.\d+Z$/, '+00:00'), isWordPress: false, wordpressCheck: wpCheck });
  const line = (x) => `  [${x.found ? 'x' : ' '}] ${x.weight.padEnd(6)} ${x.signal}`;
  process.stderr.write([
    '', `wp2cf: ${origin} is NOT a WordPress site — nothing was migrated.`, '',
    `  URL checked : ${home.url} (HTTP ${home.status})`,
    '  Rule        : ' + wpCheck.rule, '  Signals     :',
    ...wpCheck.signals.map(line),
    '  Looks like  : ' + (wpCheck.otherPlatformHints.length ? wpCheck.otherPlatformHints.join(', ') : 'no known platform marker'),
    '  Server      : ' + (wpCheck.server ?? '-') + (wpCheck.poweredBy ? ` / ${wpCheck.poweredBy}` : ''),
    `  Report      : ${ws.survey}`, '',
    'wp2cf only migrates WordPress sites. If this is WordPress behind a proxy or with these markers removed,',
    'check that the homepage HTML or /wp-json/ is reachable without login.', '',
  ].join('\n') + '\n');
  console.log(JSON.stringify({ isWordPress: false, wordpressCheck: wpCheck }, null, 4));
  process.exit(3);
}

const restUrl = (route, q = '') => {
  if (!rest) return null;
  if (rest.includes('rest_route=')) return `${origin}/?rest_route=${route}` + (q ? `&${q}` : '');
  return rest.replace(/\/+$/, '') + route + (q ? `?${q}` : '');
};
const total = async (route) => {
  const r = await httpGet(restUrl(route, 'per_page=1'), { accept: 'application/json' });
  if (!r.ok) return { error: r.status };
  return r.headers['x-wp-total'] !== undefined ? parseInt(r.headers['x-wp-total'], 10) : -1;
};

const counts = {};
let types = [];
const skipTypes = ['attachment', 'wp_block', 'wp_template', 'wp_template_part', 'wp_navigation', 'wp_font_family', 'wp_font_face', 'wp_global_styles', 'nav_menu_item'];
if (rest) {
  try {
    const [d] = await httpJson(restUrl('/wp/v2/types'));
    for (const t of Object.values(d)) if (!skipTypes.includes(t.slug))
      types.push({ slug: t.slug, rest_base: t.rest_base, name: t.name, hierarchical: t.hierarchical ?? false, viewable: t.viewable ?? true });
  } catch { types = [{ slug: 'post', rest_base: 'posts' }, { slug: 'page', rest_base: 'pages' }]; }
  for (const t of types) counts[t.rest_base] = await total(`/wp/v2/${t.rest_base}`);
  for (const r of ['categories', 'tags', 'users', 'media', 'comments']) counts[r] = await total(`/wp/v2/${r}`);
}

// Sitemaps (recursive)
const sitemapUrls = new Set(), sitemapQueries = new Set(), sitemapFiles = new Set(), seenSm = new Set();
let sitemapSource = null;
const robots = await httpGet(`${origin}/robots.txt`, { tries: 2 });
const smRoots = [...[...bodyText(robots).matchAll(/^sitemap:\s*(\S+)/gim)].map((m) => m[1]), `${origin}/wp-sitemap.xml`, `${origin}/sitemap_index.xml`, `${origin}/sitemap.xml`];
const walk = async (url, depth = 0) => {
  if (seenSm.has(url) || depth > 3) return;
  seenSm.add(url);
  const r = await httpGet(url, { tries: 2 });
  const body = bodyText(r);
  if (!r.ok || !/<(urlset|sitemapindex)/.test(body)) return;
  sitemapSource ??= url; sitemapFiles.add(url);
  const locs = [...body.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/g)].map((m) => m[1].replaceAll('&amp;', '&'));
  if (body.includes('<sitemapindex')) { for (const l of locs) await walk(l, depth + 1); }
  else for (const l of locs) {
    const q = queryPath(l, origin, hosts);
    if (q) sitemapQueries.add(q.from);
    else { const p = sitePath(l, origin, hosts); if (p) sitemapUrls.add(p); }
  }
};
for (const s of smRoots) await walk(s); // robots.txt may list only one sub-sitemap; wp-sitemap.xml / Yoast's index has the rest

// Theme + plugin fingerprints
const uniq = (re) => [...new Set([...html.matchAll(re)].map((m) => m[1]))];
const theme = uniq(/\/wp-content\/themes\/([^/'"]+)\//g);
const plugins = uniq(/\/wp-content\/plugins\/([^/'"]+)\//g);
const bodyClass = attr(qs(doc, 'body'), 'class') ?? '';
const fp = bodyClass.match(/\bpage-id-(\d+)\b/);
const frontPageId = fp ? parseInt(fp[1], 10) : null;

let samplePost = null;
if (rest) { try { const [d] = await httpJson(restUrl('/wp/v2/posts', 'per_page=1&_fields=link')); samplePost = d?.[0]?.link ?? null; } catch {} }

const risks = [];
if (!rest) risks.push('REST API disabled/blocked → fallback: crawl sitemap HTML (less metadata).');
const has = (p) => plugins.some((x) => x.includes(p));
if (has('woocommerce') || types.some((t) => t.slug === 'product')) risks.push('WooCommerce: cart/checkout/account cannot run on a static site. Catalog pages can be migrated; selling needs another platform.');
for (const [p, n] of [['contact-form-7', 'Contact Form 7'], ['wpforms', 'WPForms'], ['gravityforms', 'Gravity Forms'], ['ninja-forms', 'Ninja Forms'], ['fluentform', 'Fluent Forms'], ['elementor-pro', 'Elementor Pro forms']])
  if (has(p)) risks.push(`${n}: forms need a replacement endpoint (Worker / form service).`);
for (const f of qsa(doc, 'form')) {
  if (!/search/i.test((attr(f, 'role') ?? '') + (attr(f, 'class') ?? '') + (attr(f, 'action') ?? ''))) { risks.push('Homepage has a non-search <form> → needs a replacement.'); break; }
}
if (qsa(doc, 'form[role=search], form.search-form, input[name=s]').length) risks.push('Site search (?s=) will not work statically → replaced by client-side search or removed.');
if (has('wpml') || has('polylang') || has('translatepress')) risks.push('Multilingual plugin detected → verify language URL prefixes and hreflang.');
if (has('elementor')) risks.push('Elementor: per-page CSS + frontend JS are carried over; check sliders/popups/animations visually.');
if (has('revslider') || has('LayerSlider')) risks.push('Slider plugin: JS-driven, check visually.');
if (Number.isInteger(counts.comments) && counts.comments > 0) risks.push(`${counts.comments} public comments: kept as static HTML; new comments disabled.`);
if (Number.isInteger(counts.media) && counts.media > 15000) risks.push('Very large media library: Workers static assets max ~20k files per version — may need R2 for uploads.');

const sorted = (s) => [...s].sort(strcmp);
const survey = {
  input, homeUrl: home.url, origin, hosts, surveyedAt: new Date().toISOString().replace(/\.\d+Z$/, '+00:00'),
  name: restRoot?.name ?? (attr(qs(doc, 'meta[property="og:site_name"]'), 'content') || phpTrim(textContent(qs(doc, 'title') ?? { type: 'root', children: [] }))),
  description: restRoot?.description ?? '',
  lang: attr(qs(doc, 'html'), 'lang') || 'en',
  generator: attr(qs(doc, 'meta[name=generator]'), 'content'),
  isWordPress: true, wordpressCheck: wpCheck,
  rest, namespaces: restRoot?.namespaces ?? [],
  seoPlugin: (restRoot?.namespaces ?? []).find((n) => /yoast|rankmath|aioseo|seopress/i.test(n)) ?? null,
  types, counts,
  frontPage: frontPageId ? { type: 'page', id: frontPageId } : { type: 'posts' },
  samplePost, permalinkHint: samplePost ? new URL(samplePost).pathname : null,
  theme, plugins,
  sitemap: { source: sitemapSource, sources: [...sitemapFiles], count: sitemapUrls.size },
  sitemapPaths: sorted(sitemapUrls), sitemapQueries: sorted(sitemapQueries),
  risks,
};
writeJson(ws.survey, survey);
logmsg(`surveyed ${origin}: REST ${rest ? 'yes' : 'NO'}, ${jsonEncode(counts)}, sitemap ${sitemapUrls.size} URLs, theme ${theme.join(',')}`);
console.log(jsonEncode({ ...survey, sitemapPaths: `(${sitemapUrls.size} paths)` }, 4));
