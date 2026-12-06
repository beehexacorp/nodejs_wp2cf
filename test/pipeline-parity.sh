#!/usr/bin/env bash
# Run the whole Node and PHP pipelines on the same local WordPress-shaped fixture (rich pages: Vietnamese URLs,
# entities, inline SVG, <template>, <noscript>, srcset, forms, query pagination) in full and sample mode, and
# report every difference in content/, public/ and dist/. Sample mode also runs the visual compare (needs Playwright
# or Chrome; set WP2CF_NO_COMPARE=1 to skip). Never deploys.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
php_repo=${PHP_WP2CF_REPO:-"$root/../php_wp2cf"}
[ -x "$php_repo/bin/wp2cf" ] || { echo "PHP edition not found at $php_repo (set PHP_WP2CF_REPO)"; exit 2; }
work=$(mktemp -d "${TMPDIR:-/tmp}/wp2cf-pipeline-parity.XXXXXXXX")
port=${WP2CF_FIXTURE_PORT:-8927}
python3 "$root/test/fixture.py" "$port" --pagination --rich > "$work/origin.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
origin="http://127.0.0.1:$port"
for _ in {1..50}; do curl -fsS "$origin/wp-json/" > /dev/null 2>&1 && break; sleep .1; done
export WP2CF_CONFIG=/dev/null WP2CF_NO_DEPLOY=1 PUBLIC_PREVIEW=0
printf 'Workspaces in %s\n' "$work"
fail=0
for mode in full sample; do
  args=(--concurrency 2); [ "$mode" = full ] && args+=(--full)
  cmp=${WP2CF_NO_COMPARE:-}; [ "$mode" = full ] && cmp=1
  WP2CF_NO_COMPARE=$cmp "$root/bin/wp2cf" migrate "$origin" "$work/$mode-node" "${args[@]}" > "$work/$mode-node.log" 2>&1
  WP2CF_NO_COMPARE=$cmp "$php_repo/bin/wp2cf" migrate "$origin" "$work/$mode-php" "${args[@]}" > "$work/$mode-php.log" 2>&1
  for d in content public dist; do
    # exportedAt is a timestamp; everything else must match byte for byte
    if diff -r -I '"exportedAt"' "$work/$mode-php/$d" "$work/$mode-node/$d" > "$work/$mode-$d.diff"; then
      printf '%-6s %-7s identical (%s files)\n' "$mode" "$d" "$(find "$work/$mode-node/$d" -type f | wc -l)"
    else
      printf '%-6s %-7s DIFFERENT — see %s\n' "$mode" "$d" "$work/$mode-$d.diff"; head -20 "$work/$mode-$d.diff"; fail=1
    fi
  done
done
node - "$work" <<'JS'
const fs = require('fs'), w = process.argv[2];
console.log('\nEdition | URL coverage (sample) | Average visual diff | Comparisons');
for (const e of ['node', 'php']) {
  const v = JSON.parse(fs.readFileSync(`${w}/sample-${e}/migration/verify.json`, 'utf8'));
  let c = []; try { c = JSON.parse(fs.readFileSync(`${w}/sample-${e}/migration/compare/report.json`, 'utf8')); } catch {}
  const d = c.filter((x) => x.diffPct !== undefined);
  console.log(`${e} | ${v.coverage}% (${v.oldUrlsServed}/${v.oldUrls}) | ${d.length ? (d.reduce((t, x) => t + x.diffPct, 0) / d.length).toFixed(2) + '%' : 'skipped'} | ${d.length}`);
}
JS
[ "$fail" = 0 ] && echo "PASS: Node and PHP pipelines produce identical workspaces." || { echo "FAIL: differences above"; exit 1; }
