// Downloads same-site static assets into public/ at the SAME path, so every old URL keeps working.
// CSS is parsed for url()/@import and fetched recursively; absolute site URLs inside CSS are relativized.
import fs from 'node:fs';
import path from 'node:path';
import { sitePath, httpMany, relativize, logmsg, encPath, phpTrim } from './util.mjs';

export const ASSET_EXT = /\.(jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|css|js|mjs|json|map|woff2?|ttf|otf|eot|mp4|webm|ogg|mp3|wav|m4a|pdf|docx?|xlsx?|pptx?|zip|rar|7z|csv|txt|xml|gz)$/i;
export const MAX_FILE = 25 * 1024 * 1024; // Workers static assets per-file limit

export class Assets {
  constructor(origin, hosts, publicDir, concurrency = 8, basePath = '/') {
    Object.assign(this, { origin, hosts, publicDir, concurrency, basePath });
    this.seen = new Map();  // path => 'ok' | 'pending' | 'missing:404' | 'too-large' | 'error'
    this.queue = new Set();
  }

  isAsset(p) {
    return p != null && p !== '' && ASSET_EXT.test(p) && !p.startsWith('/wp-admin') && !p.startsWith('/wp-json')
      && (p.startsWith(this.basePath) || /^\/(wp-content|wp-includes)\//.test(p)); // subdirectory installs: stay inside the site
  }

  /** Scan an HTML/CSS/JSON string for same-site asset URLs and queue them. */
  collect(str, base = null) {
    if (!str) return;
    base ??= this.origin;
    const s = str.replaceAll('\\/', '/');
    for (const m of s.matchAll(/(?:https?:)?\/\/[^\s"'()<>,]+|(?<=["'(\s,=])\/(?!\/)[^\s"'()<>,]+/g)) {
      const u = m[0].replaceAll('&amp;', '&').replace(/[.;]+$/, '');
      const p = sitePath(u, base, this.hosts);
      if (this.isAsset(p) && !this.seen.has(p)) this.queue.add(p);
    }
    // relative references (images/logo.png, ../uploads/x.jpg) in HTML attributes, resolved against base,
    // which should be the URL of the page the HTML comes from
    for (const m of s.matchAll(/\b(?:src|href|data-src|data-lazy-src|poster)=["']([^"'\s]+)["']|\bsrcset=["']([^"']+)["']/gi)) {
      const cands = m[2] ? m[2].split(',').map((x) => phpTrim(x).split(/\s+/)[0]) : [m[1]];
      for (let u of cands) {
        u = u.replaceAll('&amp;', '&');
        if (u === '' || '/#?{'.includes(u[0]) || /^[a-z][a-z0-9+.-]*:/i.test(u)) continue;
        const p = sitePath(u, base, this.hosts);
        if (this.isAsset(p) && !this.seen.has(p)) this.queue.add(p);
      }
    }
  }

  async flush() {
    while (this.queue.size) {
      const batch = [...this.queue];
      this.queue = new Set();
      const todo = {};
      for (const p of batch) {
        if (this.seen.has(p)) continue;
        const dest = this.publicDir + p;
        let size = 0;
        try { size = fs.statSync(dest).isFile() ? fs.statSync(dest).size : 0; } catch {}
        if (size > 0 && !p.endsWith('.css')) { this.seen.set(p, 'ok'); continue; }
        this.seen.set(p, 'pending');
        todo[p] = this.origin.replace(/\/+$/, '') + encPath(p);
      }
      const keys = Object.keys(todo);
      for (let i = 0; i < keys.length; i += 40) {
        const chunk = Object.fromEntries(keys.slice(i, i + 40).map((k) => [k, todo[k]]));
        const res = await httpMany(chunk, this.concurrency, 3);
        for (const [p, r] of Object.entries(res)) this.store(p, chunk[p], r);
      }
    }
  }

  store(p, url, r) {
    if (!r.ok) { this.seen.set(p, r.status ? `missing:${r.status}` : 'error'); if (!r.status) logmsg('asset error', p, r.error); return; }
    if (r.body.length > MAX_FILE) { this.seen.set(p, 'too-large'); logmsg('too large (>25MB), left on origin:', p); return; }
    const dest = this.publicDir + p;
    let body = r.body;
    if (p.endsWith('.css')) {
      const css = body.toString('latin1'); // byte-preserving: only ASCII is rewritten
      this.collectCss(css, url);
      body = Buffer.from(relativize(css, this.hosts), 'latin1');
    }
    try { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, body); }
    catch { this.seen.set(p, 'error'); logmsg('asset not written', p, '(a file and a folder share this path, or the disk is full)'); return; }
    this.seen.set(p, 'ok');
  }

  collectCss(css, base) {
    for (const x of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)|@import\s+(['"])([^'"]+)\3/g)) {
      const u = ((x[2] ?? '') || (x[4] ?? '')).trim();
      if (u === '' || u.startsWith('data:')) continue;
      const p = sitePath(u, base, this.hosts);
      if (this.isAsset(p) && !this.seen.has(p)) this.queue.add(p);
    }
  }

  summary() { const s = {}; for (const v of this.seen.values()) { const k = v.split(':')[0]; s[k] = (s[k] ?? 0) + 1; } return s; }
  problems() { const o = []; for (const [p, v] of this.seen) if (v !== 'ok') o.push({ path: p, status: v }); return o; }
}
