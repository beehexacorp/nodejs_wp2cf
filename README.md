# nodejs_wp2cf

**wp2cf** = **WP** (WordPress) to **CF** (Cloudflare). It migrates a public WordPress site to a **static site on Cloudflare Workers**. This edition has the whole pipeline written in **plain Node.js 22+** (ES modules, built-in `fetch`), with no Astro and no web framework.

Give it a URL. It keeps **every old URL**, downloads all media and theme assets, rebuilds each page as plain HTML that the original theme CSS still styles, checks URL coverage, compares the result with the live site pixel by pixel, and deploys a **noindex preview**. Going live is always a separate, deliberate step.

> **Status: early (0.1.0).** A port of [php_wp2cf](https://github.com/beehexacorp/php_wp2cf) 0.1.3. On the same input it writes the same files as the PHP edition, byte for byte (see [Tests](#tests)). Checked on a local fixture and in sample mode on one real Bricks site. It has not yet run a full migration of a real site. Other themes may need fixes. Issues and pull requests are welcome.

## Names

| What | Name |
| :-- | :-- |
| Command line | `wp2cf` |
| npm package | `nodejs_wp2cf` (private, not published) |
| Claude Code skill | `nodejs_wp2cf` (type `/nodejs_wp2cf <url>`) |
| Repository | `beehexacorp/nodejs_wp2cf` |

The skill is called `nodejs_wp2cf` so it does not clash with the Astro skill `wp2cf` or the PHP skill `php_wp2cf`. All three read the same config file and environment variables (`~/.config/wp2cf/env`, `WP2CF_*`).

## How it differs from the other editions

| | wp2cf | php_wp2cf | nodejs_wp2cf |
| :-- | :-- | :-- | :-- |
| Language | Node + Astro | PHP 8.4+ | Node.js 22+, plain ESM |
| Static generator | Astro | own (`build.php`) | own (`build.mjs`), same output as PHP |
| HTML parser | Astro/Node | `Dom\HTMLDocument` (built in) | parse5 + css-select |
| Pixel diff | Node | GD | pngjs |
| Local server for the compare | Astro preview | `php -S` | `scripts/serve.mjs` |
| Workspace format | Astro project | `content/`, `public/`, `dist/` | same as PHP |

nodejs_wp2cf is a line-by-line port of php_wp2cf, not of the Astro wp2cf. A workspace made by one of the two plain editions can be continued by the other. Use it when you want the PHP edition's behaviour with only Node installed.

## Why

- WordPress hosting is a recurring cost and a security chore for sites that rarely change.
- A static site on Cloudflare is fast and cheap, and has no PHP or database to patch.
- Rebuilding a theme by hand is slow and changes the look. wp2cf keeps the original HTML and CSS.

## Requirements

- Node.js 22+ and npm
- `bash` and `curl`
- Optional: Playwright with Chromium for the screenshots. Without it the compare falls back to a Chrome/Chromium binary, which cannot scroll, so expect false diffs on lazy-loaded pages.
- A Cloudflare account, only to deploy (`npx wrangler`)

## Dependencies

Five small npm packages, all pure JavaScript (no native builds):

| Package | Why |
| :-- | :-- |
| `parse5` | Node has no HTML parser. parse5 is the reference HTML5 parser, so pages parse the same way as in a browser and in PHP's `Dom\HTMLDocument`. |
| `parse5-htmlparser2-tree-adapter` | gives parse5 a tree that `css-select` can query. |
| `css-select` | `querySelector`-style selectors, used to find content roots, SEO tags, scripts and styles. |
| `domutils` | tree edits (remove, replace) on that tree; `css-select` depends on it too. |
| `pngjs` | reads and writes PNG files for the pixel diff. Node has no image codec. |

The HTML serializer is our own (`lib/dom.mjs`), so attribute and text escaping match PHP's output exactly.

## Install

```bash
git clone https://github.com/beehexacorp/nodejs_wp2cf.git
cd nodejs_wp2cf && npm install
./bin/wp2cf help
npm link              # optional: puts `wp2cf` on your PATH (do not also link php_wp2cf: same command name)

# optional, for trustworthy screenshots
npm i -g playwright && npx playwright install chromium
```

### As a Claude Code skill

```bash
ln -s "$PWD/skills/nodejs_wp2cf" ~/.claude/skills/nodejs_wp2cf
```

Run this in the repository root after `npm install`. The skill finds its npm packages through the symlink, because Node resolves the real path. Then type `/nodejs_wp2cf <url>` in Claude Code. The agent instructions are in [`skills/nodejs_wp2cf/SKILL.md`](skills/nodejs_wp2cf/SKILL.md).

## Quick start

```bash
wp2cf migrate https://example.com ./example          # sample: 3 pages, preview deploy
wp2cf migrate https://example.com ./example --full   # the whole site
```

A run is a **sample of 3 pages** by default, so you can look at the result before migrating everything.

## Commands

| Command | Result |
| :-- | :-- |
| `wp2cf migrate <url> [workspace] [--full]` | the whole pipeline below |
| `wp2cf survey <url> --out <ws>` | WordPress check (exit 3 and a report if the site is not WordPress), REST availability, counts, theme, plugins, sitemaps, risks |
| `wp2cf export --out <ws>` | REST API + full crawl, assets downloaded to the same paths |
| `wp2cf scaffold --out <ws>` | `wrangler.jsonc`, `_redirects`, `_headers` |
| `wp2cf build --out <ws> [--preview]` | `dist/` with pages, `sitemap.xml`, `feed.xml`, `404.html` |
| `wp2cf verify --out <ws> [--strict-links]` | URL coverage, broken links, empty files, 25 MB limit |
| `wp2cf compare --out <ws> --target <url>` | old / new / diff PNGs and a ranked report |
| `wp2cf deploy <ws> preview\|production` | deploy with wrangler |
| `wp2cf summary <ws>` | JSON summary of a run |
| `wp2cf --version` | version |

## Configuration

Optional file `~/.config/wp2cf/env` (or set the variables in your shell):

| Variable | Meaning |
| :-- | :-- |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | deploy credentials (or run `npx wrangler login`) |
| `WP2CF_PREVIEW_ZONE` | preview at `https://<site-slug>.<zone>` |
| `WP2CF_WORKSPACE` | workspace folder (default `$PWD/wp2cf-sites`) |
| `WP2CF_NO_DEPLOY=1`, `WP2CF_NO_COMPARE=1` | skip the deploy or the visual compare |
| `WP2CF_NO_PLAYWRIGHT=1`, `WP2CF_CHROME` | force the Chrome fallback, or pick the binary |
| `WP2CF_CONFIG` | use another config file (`/dev/null` for none) |

## How it works

Everything stays in the workspace as plain files:

- `content/`: one HTML file per URL with JSON frontmatter. Edit `content/pages/*.html`, then run `wp2cf build` again.
- `public/`: downloaded assets at their original paths, so `/wp-content/uploads/...` still resolves.
- `dist/`: the build the Worker serves.
- `migration/`: survey, crawl, verify and compare results.

Design choices:

- **HTML, not Markdown.** The original theme CSS still applies, so the site looks the same without theming.
- **Shells** (header, sidebar, footer) are found by diffing pages of one template and stored once.
- **Fragments** (stylesheets, inline styles, scripts) are deduplicated. Comment, form, captcha and stats scripts are dropped.
- **Large files** over 25 MB (the Workers limit) stay on the origin and are listed.
- **Query-string pagination** (`?paged=2`, `?query-9-page=2`) is crawled and exported as static pages.

## Tests

The tests run this edition and php_wp2cf (expected at `../php_wp2cf`, or set `PHP_WP2CF_REPO`) on the same input and diff the results byte for byte. They need PHP 8.4+ and Python 3 for the local fixture site. Nothing is deployed.

```bash
bash test/build-parity.sh [workspace]   # both static generators on one exported workspace: dist/ must match
bash test/export-parity.sh <workspace>  # export (from saved raw HTML) + scaffold + build on copies of a real
                                        # workspace: content/, public/, dist/ must match (no live-site drift);
                                        # fully offline: HTTP goes to a closed local proxy port (Node 22.21+,
                                        # NODE_USE_ENV_PROXY), saved public/ reused
bash test/pipeline-parity.sh            # whole pipeline, full + sample, on a local WordPress-shaped fixture:
                                        # content/, public/, dist/ must match; prints coverage + visual diff
bash test/full-smoke.sh                 # query aliases, recursive CSS assets, non-WordPress site → exit 3
```

Results on 2026-12-06:

| Input | Edition | URL coverage | Average visual diff | Output vs PHP |
| :-- | :-- | --: | --: | :-- |
| Local fixture, sample | Node | 100% (3/3) | 0.00% (6 shots) | identical |
| Local fixture, sample | PHP | 100% (3/3) | 0.00% (6 shots) | |
| Real Bricks site, sample | Node | 100% (3/3) | 0.00% (6 shots) | identical except one per-request nonce the live site changes on every fetch |
| Real Bricks site, sample | PHP | 100% (3/3) | 0.00% (6 shots) | |

`build-parity.sh` on the real site's PHP workspace: 169 of 169 output files identical. `export-parity.sh` on a saved sample workspace of the same site (2026-12-07): 7 content, 163 public and 169 dist files identical.

## Limits

A static site cannot do everything WordPress did. The tool flags these instead of hiding them:

- Forms, site search and new comments need a replacement (a Worker endpoint, a form service, client-side search).
- WooCommerce cart and checkout, memberships and logins cannot be migrated.
- Listing pages (blog, category, tag, pagination) are snapshots.
- Pages reachable only through JavaScript (infinite scroll, `admin-ajax`), or with no link, sitemap entry or REST record, are missed.
- Without the REST API only the crawl is used, so dates and categories are missing.

100% URL coverage only covers URLs the crawler found. Compare REST counts, listings and sitemaps with the live site before calling a full run done.

## Known issues

- Not yet tested on a full migration of a real site; the PHP edition's known issues apply as well.
- PHP behaviour is copied on purpose, including its edge cases. A fix in one edition should go to the other, or the parity tests will fail.

## Responsible use

Only migrate sites you own or are authorised to migrate. Be gentle with small hosts (`--concurrency 2`).

## Contributing

Issues and pull requests are welcome. Run the three tests before opening a pull request. Say which site type you tested on (theme, page builder, plugins) and attach the relevant part of `migration/verify.json` or `migration/compare/report.json`. Do not include private site data.

## Credits and licence

Built by [Beehexa](https://www.beehexa.com/). Sibling editions: wp2cf (Node + Astro) and php_wp2cf (PHP). Questions: hello@beehexa.com.

[MIT](LICENSE)

## Read more on beehexa.com

- [We Moved a 216-Page WordPress Site to Static: Full Results](https://www.beehexa.com/blog/wordpress-to-static-benchmark/), the benchmark behind the numbers
- [Convert WordPress to a Static Site: 4 Methods Compared](https://www.beehexa.com/blog/wordpress-to-static-site/)
- [How to Migrate a WordPress Site to a New Host, or to a Static Site](https://www.beehexa.com/blog/migrate-wordpress-site/)
- [About this edition and the other wp2cf editions](https://www.beehexa.com/resources/open-source/nodejs_wp2cf/)
