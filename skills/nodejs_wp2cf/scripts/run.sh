#!/usr/bin/env bash
# One-shot pipeline: survey → export → scaffold → build → verify → local server → visual compare → preview deploy.
# Usage: run.sh <wordpress-url> [workspace] [--full] [export options, e.g. --max-pages N --concurrency 4]
#   default : SAMPLE — only 3 pages (homepage, one content page, one listing page), then a preview deploy
#   --full  : the whole site (every URL)
# Default workspace: ${WP2CF_WORKSPACE:-$PWD/wp2cf-sites}/<domain>
# Optional config file ~/.config/wp2cf/env (sourced): CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID,
#   WP2CF_PREVIEW_ZONE (preview at <site-slug>.<zone>), WP2CF_WORKSPACE, WP2CF_NO_DEPLOY=1, WP2CF_NO_COMPARE=1
set -euo pipefail
[ -f "${WP2CF_CONFIG:-$HOME/.config/wp2cf/env}" ] && set -a && . "${WP2CF_CONFIG:-$HOME/.config/wp2cf/env}" && set +a
URL="${1:?usage: run.sh <wordpress-url> [workspace] [--full]}"; shift
B="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)' 2>/dev/null \
  || { echo "wp2cf needs Node.js 22+"; exit 2; }
HOST=$(node -e 'let u=process.argv[1]; if(!u.startsWith("http")) u="https://"+u; console.log(new URL(u).hostname.replace(/^www\./,""))' "$URL")
WS="${WP2CF_WORKSPACE:-$PWD/wp2cf-sites}/$HOST"
if [ $# -gt 0 ] && [[ "$1" != --* ]]; then WS="$1"; shift; fi
MODE=--sample; EXPORT_ARGS=()
for x in "$@"; do if [ "$x" = --full ]; then MODE=""; else EXPORT_ARGS+=("$x"); fi; done
mkdir -p "$WS"; WS="$(cd "$WS" && pwd)"

# survey first: it checks that the site is WordPress; exit 3 = not WordPress (report already printed), stop here
SURVEY_RC=0; node "$B/survey.mjs" "$URL" --out "$WS" > /dev/null || SURVEY_RC=$?
if [ "$SURVEY_RC" = 3 ]; then exit 3; elif [ "$SURVEY_RC" != 0 ]; then echo "[wp2cf] survey failed (exit $SURVEY_RC)"; exit "$SURVEY_RC"; fi
node "$B/export.mjs" --out "$WS" $MODE ${EXPORT_ARGS[@]+"${EXPORT_ARGS[@]}"}
node "$B/scaffold.mjs" --out "$WS" > "$WS/migration/scaffold.json"
cat "$WS/migration/scaffold.json" >&2
node "$B/build.mjs" --out "$WS" > "$WS/migration/build.log" 2>&1 || { tail -30 "$WS/migration/build.log"; exit 1; }
node "$B/verify.mjs" --out "$WS" > /dev/null || echo "[wp2cf] verify reported problems (migration/verify.json)"

if [ "${WP2CF_NO_COMPARE:-}" != 1 ]; then
  PORT=$(( 8800 + RANDOM % 100 ))
  node "$B/serve.mjs" "$WS/dist" $PORT > "$WS/migration/server.log" 2>&1 & SRV=$!
  trap 'kill $SRV 2>/dev/null || true' EXIT
  for i in $(seq 1 30); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 1; done
  node "$B/compare.mjs" --out "$WS" --target "http://127.0.0.1:$PORT" --n 12 > /dev/null || echo "[wp2cf] compare failed or skipped (see output above)"
  kill $SRV 2>/dev/null || true
fi

PREVIEW=""
if [ "${WP2CF_NO_DEPLOY:-}" != 1 ]; then
  if [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || npx --yes wrangler@4 whoami 2>/dev/null | grep -q "associated with"; then
    if bash "$B/deploy.sh" "$WS" preview > "$WS/migration/deploy.log" 2>&1; then
      PREVIEW=$(node -e 'const fs=require("fs"),w=process.argv[1]; let s={}; try{s=JSON.parse(fs.readFileSync(w+"/migration/scaffold.json","utf8"))}catch{} const l=fs.readFileSync(w+"/migration/deploy.log","utf8"); const m=l.match(/https:\/\/[^\s]+workers\.dev/); console.log(s.previewUrl ?? (m?m[0]:""))' "$WS")
    else echo "[wp2cf] preview deploy failed:"; tail -20 "$WS/migration/deploy.log"; fi
  else echo "[wp2cf] no Cloudflare credentials — skipped deploy (npx wrangler login, or CLOUDFLARE_API_TOKEN)"; fi
fi
node "$B/summary.mjs" "$WS" "$PREVIEW"
