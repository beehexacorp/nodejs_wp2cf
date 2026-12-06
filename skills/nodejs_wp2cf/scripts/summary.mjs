// Prints the final JSON summary of a run. Usage: node summary.mjs <workspace> [preview-url]
import { readJson, realOr, jsonEncode } from '../lib/util.mjs';
const ws = realOr(process.argv[2] ?? '.');
const r = (f) => readJson(`${ws}/migration/${f}`, {});
const s = r('survey.json'), e = r('export.json'), v = r('verify.json'), c = readJson(`${ws}/migration/compare/report.json`, []);
const d = (Array.isArray(c) ? c : []).filter((x) => x.diffPct !== undefined);
const skipped = Array.isArray(c) && c[0]?.skipped ? `skipped: ${c[0].reason}` : (Array.isArray(c) && c.length ? 'no screenshots succeeded (see migration/compare/report.json)' : 'skipped');
const round2 = (x) => Math.round(x * 100) / 100;
console.log(jsonEncode({
  workspace: ws, mode: e.sample ? 'sample (3 pages)' : 'full', preview: process.argv[3] || null,
  origin: s.origin ?? null, risks: s.risks ?? null, export: e, coverage: v.coverage ?? null,
  missingOld: (v.missingOld ?? []).length, brokenInternal: v.brokenInternal ?? null,
  assetsLeftOnOrigin: (v.assetsLeftOnOrigin ?? []).length, pagesWithForms: v.pagesWithForms ?? null,
  visual: d.length ? { avgDiffPct: round2(d.reduce((t, x) => t + x.diffPct, 0) / d.length), worst: d.slice(0, 5).map((x) => `${x.viewport} ${x.path} ${x.diffPct}%`) } : skipped,
}, 4));
