// Step 6 — visual comparison old vs new. Usage:
//   node compare.mjs --out <workspace> --target <http://127.0.0.1:8800 | https://preview…> [--n 12] [--paths /a/,/b/] [--height 3000]
// Screenshots: Playwright (scripts/shot.mjs scrolls the page, so lazy-loaded images load, and freezes animations);
// otherwise a Chrome/Chromium binary (WP2CF_CHROME, or on PATH, or a Playwright download) driven from the command
// line — that cannot scroll, so lazy-loaded content may differ between old and new: treat its numbers as a rough guide.
// Screenshots both sites at desktop (1366) and mobile (390), computes the % of differing pixels, writes
// migration/compare/<slug>-<vp>.png (old | new | diff side by side) and migration/compare/report.json.
// The agent then LOOKS at the worst images and fixes templates/CSS.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cliArgs, fail, workspace, readJson, writeJson, rrmdir, slugify, rawurlencode, logmsg, realOr, jsonEncode } from '../lib/util.mjs';
import { readPng, writePng, MtRand } from '../lib/png.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const a = cliArgs();
const ws = workspace(realOr(a.out ?? '.'));
if (!a.target) fail('usage: compare.mjs --out <dir> --target <url>', 2);
const outDir = `${ws.root}/migration/compare`;
// No way to take screenshots: still write report.json (one "skipped" row with the reason), so the run's summary
// says why there is no visual check instead of silently showing nothing
const skip = (reason, fix) => {
  rrmdir(outDir);
  writeJson(`${outDir}/report.json`, [{ skipped: true, reason, fix }]);
  fail(`compare skipped: ${reason}. ${fix}`, 2);
};

function findChrome() {
  for (const b of [process.env.WP2CF_CHROME, 'chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome'].filter(Boolean)) {
    if (path.isAbsolute(b) && fs.existsSync(b)) return b;
    const r = spawnSync('bash', ['-c', 'command -v "$1"', '_', b], { encoding: 'utf8' });
    if (r.stdout.trim()) return r.stdout.trim();
  }
  const pw = path.join(os.homedir(), '.cache/ms-playwright');
  try {
    for (const d of fs.readdirSync(pw).filter((x) => x.startsWith('chromium-')).sort()) {
      for (const sub of ['chrome-linux', 'chrome-linux64']) { const p = path.join(pw, d, sub, 'chrome'); if (fs.existsSync(p)) return p; }
    }
  } catch {}
  return null;
}
const chrome = findChrome();
let usePlaywright = false;
if (!process.env.WP2CF_NO_PLAYWRIGHT) {
  const t = path.join(os.tmpdir(), `wp2cf-probe-${process.pid}.json`);
  fs.writeFileSync(t, '[]');
  usePlaywright = spawnSync(process.execPath, [`${here}/shot.mjs`, t], { stdio: 'ignore' }).status === 0;
  fs.rmSync(t, { force: true });
}
if (!usePlaywright && !chrome) skip(
  process.env.WP2CF_NO_PLAYWRIGHT ? 'no browser: WP2CF_NO_PLAYWRIGHT is set and no Chrome/Chromium binary was found'
    : 'no browser: Playwright is not installed for Node and no Chrome/Chromium binary was found',
  'Install Playwright (npm i -g playwright && npx playwright install chromium) or a Chrome/Chromium binary, or set WP2CF_CHROME=/path/to/chrome');
logmsg('screenshots via ' + (usePlaywright ? 'Playwright' : `Chrome CLI (${chrome}): no scrolling, numbers are a rough guide`));

const survey = readJson(ws.survey);
const index = readJson(`${ws.root}/migration/index.json`, []);
rrmdir(outDir);
fs.mkdirSync(outDir, { recursive: true });
const H = parseInt(a.height ?? 3000, 10);

let paths;
if (a.paths) paths = String(a.paths).split(',');
else {
  const n = parseInt(a.n ?? 12, 10);
  const byKind = new Map();
  for (const i of index) if (!byKind.has(i.kind)) byKind.set(i.kind, i.permalink);
  const set = new Set([readJson(`${ws.data}/site.json`, {}).basePath ?? '/', ...byKind.values()]);
  const rest = index.map((i) => i.permalink).filter((p) => !set.has(p));
  const rng = new MtRand(7); // same seed and generator as PHP mt_srand(7)/mt_rand: both editions pick the same pages
  while (set.size < n && rest.length) { const k = rng.range(0, rest.length - 1); set.add(rest.splice(k, 1)[0]); }
  paths = [...set];
}

const VIEWPORTS = [['desktop', 1366, null], ['mobile', 390, 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1']];

function shot(url, w, h, ua, file) {
  const args = ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
    `--window-size=${w},${h}`, '--virtual-time-budget=' + (process.env.WP2CF_WAIT_MS || '15000'), '--run-all-compositor-stages-before-draw', `--screenshot=${file}`];
  if (ua) args.push(`--user-agent=${ua}`);
  args.push(url);
  fs.rmSync(file, { force: true });
  spawnSync(chrome, args, { stdio: 'ignore', timeout: 90_000, killSignal: 'SIGKILL' });
  try { return fs.statSync(file).size > 0; } catch { return false; }
}
/** Last row that is not (almost) white — page content height inside the fixed-size screenshot. */
function contentHeight(im) {
  for (let y = im.height - 1; y >= 0; y--) for (let x = 0; x < im.width; x += 3) {
    const o = (y * im.width + x) * 4;
    if (im.data[o] < 250 || im.data[o + 1] < 250 || im.data[o + 2] < 250) return y + 1;
  }
  return 1;
}

// jobs: every (viewport, path) × (old, new)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wp2cf-compare-'));
const jobs = [];
// query pages were exported under a static path (/blog/?paged=2 → /blog/page/2/): screenshot the old site at its
// original URL (crawl.json queries: static path → old URL)
const crawlQ = readJson(`${ws.root}/migration/crawl.json`, {}).queries;
const oldUrlOf = crawlQ && !Array.isArray(crawlQ) ? crawlQ : {};
const encPath = (p) => p.split('/').map(rawurlencode).join('/');
for (const [vp, w, ua] of VIEWPORTS) for (const p of paths) {
  const enc = encPath(p);
  const old = oldUrlOf[p] ?? null;
  const q = old === null ? -1 : old.indexOf('?');
  const oldEnc = old === null ? enc : (q < 0 ? encPath(old) : encPath(old.slice(0, q)) + '?' + old.slice(q + 1));
  jobs.push({ vp, path: p, width: w, ua, url: survey.origin.replace(/\/+$/, '') + oldEnc, out: `${tmp}/${jobs.length}-old.png`, which: 'old' });
  jobs.push({ vp, path: p, width: w, ua, url: String(a.target).replace(/\/+$/, '') + enc, out: `${tmp}/${jobs.length}-new.png`, which: 'new' });
}
const done = {};
if (usePlaywright) {
  fs.writeFileSync(`${tmp}/jobs.json`, JSON.stringify(jobs.map((j) => ({ url: j.url, width: j.width, height: 900, ua: j.ua, out: j.out }))));
  let out = '';
  try { out = execFileSync(process.execPath, [`${here}/shot.mjs`, `${tmp}/jobs.json`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 }); }
  catch (e) { out = String(e.stdout ?? ''); }
  const line = out.trim().split('\n').reverse().find((l) => l.startsWith('['));
  try { for (const r of JSON.parse(line ?? '[]')) done[r.out] = Boolean(r.ok); } catch {}
} else {
  for (const j of jobs) done[j.out] = shot(j.url, j.width, H, j.ua, j.out);
}

const report = [];
for (let k = 0; k < jobs.length; k += 2) {
  const [jo, jn] = [jobs[k], jobs[k + 1]];
  const okO = Boolean(done[jo.out]), okN = Boolean(done[jn.out]);
  const r = { path: jo.path, viewport: jo.vp, old: okO ? 'ok' : 'screenshot failed', new: okN ? 'ok' : 'screenshot failed' };
  const A = okO ? readPng(jo.out) : null, B = okN ? readPng(jn.out) : null;
  if (A && B) {
    const w = jo.width;
    const hA = usePlaywright ? A.height : contentHeight(A), hB = usePlaywright ? B.height : contentHeight(B);
    const hh = Math.min(usePlaywright ? 5000 : H, Math.max(hA, hB));
    const OW = w * 3 + 20;
    const out = Buffer.alloc(OW * hh * 4);
    for (let i = 0; i < out.length; i += 4) { out[i] = out[i + 1] = out[i + 2] = 136; out[i + 3] = 255; }
    // pixel of an image on a white canvas of w × hh (what PHP does with imagecopy onto a white truecolor image)
    const px = (im, x, y) => {
      if (x >= im.width || y >= im.height) return [255, 255, 255];
      const o = (y * im.width + x) * 4;
      return [im.data[o], im.data[o + 1], im.data[o + 2]];
    };
    const put = (x, y, c) => { const o = (y * OW + x) * 4; out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; };
    let bad = 0;
    for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) {
      const c1 = px(A, x, y), c2 = px(B, x, y);
      put(x, y, c1);
      put(w + 10 + x, y, c2);
      const d = Math.abs(c1[0] - c2[0]) + Math.abs(c1[1] - c2[1]) + Math.abs(c1[2] - c2[2]);
      if (d > 48) { bad++; put(w * 2 + 20 + x, y, [255, 0, 0]); }
      else { const v = Math.trunc(200 + (c1[0] + c1[1] + c1[2]) / 3 / 5); put(w * 2 + 20 + x, y, [v, v, v]); }
    }
    const file = `${outDir}/${jo.path.replace(/^\/+|\/+$/g, '') !== '' ? slugify(jo.path) : 'home'}-${jo.vp}.png`;
    writePng(file, OW, hh, out);
    Object.assign(r, { diffPct: Math.round(10000 * bad / (w * hh)) / 100, heightOld: hA, heightNew: hB, image: 'migration/compare/' + path.basename(file) });
  }
  report.push(r);
  logmsg(`compare ${jo.vp} ${jo.path} → ${r.diffPct ?? r.new}%`);
}
rrmdir(tmp);
report.sort((x, y) => (y.diffPct ?? 999) - (x.diffPct ?? 999));
writeJson(`${outDir}/report.json`, report);
const ok = report.filter((r) => r.diffPct !== undefined);
console.log(jsonEncode({ samples: report.length, avgDiffPct: ok.length ? Math.round(100 * ok.reduce((t, r) => t + r.diffPct, 0) / ok.length) / 100 : null, worst: report.slice(0, 6) }, 4));
