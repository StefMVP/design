<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/banner-dark.webp">
  <img src="docs/readme/banner-light.webp" width="100%" alt="A web page split in two: an AI-styled half with four numbered lint findings, and the clean version of the same page">
</picture>

# design

Write your design taste down once, then check web pages, READMEs and HTML reports against it. No AI calls: each rule is a script.

## Why

- **Taste as data.** A Taste Profile sets budgets: hue count, intro length, image size, button width ratio. Rules read the budgets.
- **Real browser checks.** `lint ui` loads the page in Chromium at desktop 1440x900 and mobile 390x844 and measures what renders.
- **Fix hints, not scores.** Each finding has a rule, a file and line, and the change to make.
- **Layered profiles.** Built-in profiles, your global plugins, org plugins and project files. `--strict-public` uses only built-in and project rules, so a public CI run does not depend on your machine.
- **For agents too.** `design context` prints the active profile as text or JSON, so a coding agent reads the rules before it builds.

## Quick start

You need [Bun](https://bun.sh) 1.2 or later. `lint ui` and `media` also need Chromium (Playwright) and `ffmpeg`.

```sh
git clone https://github.com/StefMVP/design.git && cd design
bun install
ln -s "$PWD/bin/design" ~/.local/bin/design

design lint readme README.md
design lint ui http://localhost:3000 --viewports desktop,tablet,mobile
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
| `design lint ui <url-or-file>` | Contrast, hue budget, button width ratio, eyebrow text and layout overflow at each viewport. |
| `design lint readme <path-or-repo>...` | Intro length, eyebrows, em-dashes, AI filler, broken links, image size, alt text, light and dark image pairs, banner size. |
| `design lint report <file>` | Copy rules for an HTML report, plus CSP, data URI images and video controls for Folio. |
| `design report build <spec.json> --out <dest.html>` | Build a standalone Folio HTML report from a JSON spec, embed images, inject height sync and run `lint report`. |
| `design context [--target ui\|readme\|report]` | Print the active profile, its budgets, bans and plugin briefs. |
| `design media <manifest.toml>` | Render HTML to PNG or WebP in light and dark at 2x. Use it for README heroes. |
| `design extract <url-or-img> --out <dir>` | Pull colors, type and spacing from a site or image. |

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
