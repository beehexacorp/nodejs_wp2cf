# Changelog

## Unreleased

- New `test/export-parity.sh`, fully offline: re-exports a saved workspace with both editions while all HTTP goes to a
  closed local proxy port and the saved `public/` is reused, so it never contacts the site the workspace came from.
- build: the old-query redirect script on a page now writes non-ASCII targets as `\uXXXX`, like PHP (it was the
  only byte difference, on pages with Vietnamese URLs and `?paged=` links). The test fixture covers this case now.

## 0.1.0 (early)

- First release: the php_wp2cf 0.1.3 pipeline (with its unreleased fixes up to 2026-12-06: WordPress check with
  exit 3, relative asset references, `fullBody` pages, path-traversal-safe paths, JSONC `wrangler.jsonc`, write-error
  checks, `--strict-links`, compare always writes `report.json`) rewritten in plain Node.js 22+ ESM.
- Same CLI (`wp2cf`), environment variables (`WP2CF_*`), config file (`~/.config/wp2cf/env`) and workspace format
  (`content/pages/*.html` with frontmatter, `content/_data/shells.json`, `fragments.json`, `public/` assets).
- HTML parsing (parse5 + css-select) and serialization match PHP's `Dom\HTMLDocument` byte for byte; the compare picks
  the same sample pages as PHP (a port of `mt_srand`/`mt_rand`).
- `scripts/serve.mjs` replaces `php -S` for the local visual compare.
- Tests: `test/build-parity.sh`, `test/pipeline-parity.sh` (both editions on the same input, byte-for-byte diff of
  `content/`, `public/`, `dist/`) and `test/full-smoke.sh`.
