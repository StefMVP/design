# design

Mechanical UI, README, and HTML report linter with Plugin API v1 support.

## Commands

- `design lint ui <url-or-file> [--profile NAME] [--vw W] [--vh H] [--json] [--strict-public]`
- `design lint readme <path-or-repo> [--json] [--strict-public]`
- `design lint report <file> [--json] [--strict-public]`
- `design context [--profile NAME] [--target ui|readme|report] [--strict-public]`
- `design media <manifest.toml>`
- `design extract <url-or-img> --out <dir>`

## Verification

```bash
fleet gate validate
fleet gate run --tier pre-submit
test-guard check
bun test
```
