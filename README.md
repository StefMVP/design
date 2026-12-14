<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/banner-dark.webp">
  <img src="docs/readme/banner-light.webp" width="100%" alt="A web page split in two: an AI-styled half with four numbered lint findings, and the clean version of the same page">
</picture>

# design

Coding agents ship ugly UI. Write your taste down once, and design checks every page, README and report in a real browser.

## Why

- **AI-made pages all look the same.** Purple gradients, eyebrow pills, rows of KPI cards, buttons of every width. I got tired of fixing the same things in every review, so I wrote them down as rules.
- **It checks what renders, not what the code says.** `lint ui` opens the page in Chromium at desktop and phone sizes and measures it: contrast, colors, button widths, overflow, copy.
- **No AI calls.** Each rule is a plain script. The same page gives the same result every time, and a run costs nothing.
- **Every finding says what to fix.** You get the rule, the file and line, and the change to make. No scores.
- **Your taste is a file.** Budgets like hue count, intro length and image size live in a profile. Add your own rules per machine, team or project. `--strict-public` uses only the built-in and project rules, so CI gives the same result on every machine.
- **Agents read the rules first.** `design context` prints the active profile, so a coding agent knows your taste before it builds anything.

## Quick start

You need [Bun](https://bun.sh) 1.2 or later. `lint ui` and `media` also need Chromium (Playwright) and `ffmpeg`.

```sh
git clone https://github.com/StefMVP/design.git && cd design
bun install
ln -s "$PWD/bin/design" ~/.local/bin/design

design lint readme README.md
design lint ui http://localhost:3000 --viewports all
design context --target readme
```

```text
FAIL README.md (2 error(s), 1 warning(s))
  [error] readme/intro-word-cap README.md:6 - header intro has 29 words (max 25)
  [error] readme/image-kb-budget README.md:2 - local image "docs/readme/banner.png" is 717 KB (max 500 KB)
  [warning] readme/theme-picture-pairing README.md:18 - image "docs/readme/demo.webp" has no light/dark <picture> prefers-color-scheme pairing
```

Add `--json` to any command for machine output.

## Commands

| Command | Does |
|---|---|
| `design lint ui <url-or-file>` | Contrast, hue budget, button width ratio, dialog layout, eyebrow text, font family and layout overflow across 6 responsive viewports. |
| `design lint readme <path-or-repo>...` | Intro length, eyebrows, em-dashes, AI filler, broken links, image size, alt text, light and dark image pairs, banner size. |
| `design lint report <file>` | Structural and Folio CSP rules for an HTML report, allowing data URI or relative `media/` sidecar images and checking video controls for [Folio](https://github.com/StefMVP/folio). |
| `design report build <spec.json> --out <dest.html>` | Build a Folio HTML report (`technical-report`, `visual-review`, or `walkthrough`) with auto-sidecar images over 256 KiB (`--inline-images`), sidecar video, `--audience` filtering, `compare` blocks and `lint report`. |
| `design verify-video <url...>` | Verify iOS Safari and AVPlayer video playback: `playsinline`, iframe `allowfullscreen`, HTTP 206/416 byte ranges, H.264/HEVC codecs, `faststart` and real Chromium playback. |
| `design audit <manifest.toml>` | Audit multiple routes and interactive states across responsive viewports in parallel (`--concurrency`), capture screenshots, collect DOM telemetry and suggest candidate rules. |
| `design proto <manifest.toml>` | Inject CSS and JS overlays onto live pages, capture 2x frames and generate a pan and zoom HTML board with `?solo=<id>`. |
| `design context [--target ui\|readme\|report]` | Print the active profile, its budgets, bans and plugin briefs. |
| `design media <manifest.toml>` | Render HTML to PNG or WebP in light and dark at 2x. Use it for README heroes. |

## Profiles and plugins

Four profiles are built in: `dev-utility`, `mobile-triage`, `technical-report` and `readme-editorial`. A plugin can change them or add new ones. Later layers win:

1. Built-in profiles.
2. Global plugins in `~/.config/design/plugins/<id>/plugin.toml`.
3. Org plugins in `DESIGN_ORG_PLUGINS` or `.design/org-plugins/`.
4. Project files in `.design/plugins/`, `.design/profiles/` and `.design/config.toml`.

```toml
# ~/.config/design/plugins/my-taste/plugin.toml
id = "my-taste"
version = "1.0.0"
api_version = 1
scope = "global"
hosts = ["design"]
capabilities = ["rules", "prompt"]

[prompt]
brief = "BRIEF.md"            # Shown by design context

[rules]
profiles = ["profiles/readme-editorial.toml"]
```

## README heroes

`design media` renders a hero from HTML and CSS, so all text stays sharp and the image is easy to change. This repository's hero is in [`docs/readme/hero/`](docs/readme/hero/):

```sh
cd docs/readme/hero && design media media.toml
```

## Develop

```sh
bun run typecheck
bun test
bun run lint:self
```

## License

MIT. See [LICENSE](LICENSE).
