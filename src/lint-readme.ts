import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { resolveDesignContext, runLintPlugins } from "./plugins.ts";
import type { Finding, PluginOutcome } from "./schemas.ts";

const DEFAULT_MAX_INTRO_WORDS = 25;
const DEFAULT_MAX_IMAGE_KB = 500;
const DEFAULT_MAX_ANIMATED_IMAGE_KB = 1500;

function isAnimatedImage(absPath: string, ext: string): boolean {
  if (ext === ".gif") return true;
  if (ext !== ".webp") return false;
  try {
    const buf = readFileSync(absPath).subarray(0, 64);
    return buf.includes(Buffer.from("ANIM"));
  } catch {
    return false;
  }
}

const UNSLOP_PATTERNS: readonly { readonly re: RegExp; readonly label: string }[] = [
  { re: /\bdelve into\b/i, label: "delve into" },
  { re: /\brevolutioniz(e|es|ing)\b/i, label: "revolutionize" },
  { re: /\bgame[- ]changing\b/i, label: "game-changing" },
  { re: /\bseamless experience\b/i, label: "seamless experience" },
  { re: /\bcomprehensive solution\b/i, label: "comprehensive solution" },
  { re: /\bleverage the power of\b/i, label: "leverage the power of" },
  { re: /\belevate your\b/i, label: "elevate your" },
  { re: /\bin today['’]s fast[- ]paced\b/i, label: "in today's fast-paced" },
  { re: /\bcutting[- ]edge solution\b/i, label: "cutting-edge solution" },
  { re: /\bsupercharge your\b/i, label: "supercharge your" },
  { re: /\bunlock the full potential\b/i, label: "unlock the full potential" },
];

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif"]);

export interface ReadmeLintResult {
  readonly file: string;
  readonly strict_public: boolean;
  readonly intro_words: number;
  readonly findings: readonly Finding[];
  readonly plugins: readonly PluginOutcome[];
}

function resolveReadmePath(target: string, cwd: string): { readonly filePath: string; readonly repoRoot: string } {
  const abs = resolve(cwd, target);
  if (!existsSync(abs)) {
    throw new Error(`README target does not exist: ${abs}`);
  }
  const st = statSync(abs);
  if (st.isDirectory()) {
    const upper = join(abs, "README.md");
    const lower = join(abs, "readme.md");
    if (existsSync(upper)) return { filePath: upper, repoRoot: abs };
    if (existsSync(lower)) return { filePath: lower, repoRoot: abs };
    throw new Error(`No README.md found in ${abs}`);
  }
  return { filePath: abs, repoRoot: dirname(abs) };
}

function isExternalOrAnchor(ref: string): boolean {
  const trimmed = ref.trim();
  return (
    trimmed.length === 0 ||
    trimmed.startsWith("#") ||
    /^(https?:|mailto:|tel:|data:|javascript:)/i.test(trimmed)
  );
}

function cleanLocalRef(ref: string): string {
  const withoutTitle = ref.trim().split(/\s+/)[0] ?? "";
  const noAngle = withoutTitle.replace(/^<|>$/g, "");
  return noAngle.split("#")[0]?.split("?")[0] ?? "";
}

function stripMarkdownForWordCount(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/[`*_~]/g, " ")
    .trim();
}

function countWords(text: string): number {
  const cleaned = stripMarkdownForWordCount(text);
  if (cleaned.length === 0) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

export async function lintReadme(options: {
  readonly target: string;
  readonly cwd: string;
  readonly strictPublic: boolean;
}): Promise<ReadmeLintResult> {
  const { filePath, repoRoot } = resolveReadmePath(options.target, options.cwd);
  const ctx = resolveDesignContext({
    repoRoot,
    strictPublic: options.strictPublic,
  });

  const maxImageKb =
    typeof ctx.projectConfig.rules?.readme_max_image_kb === "number"
      ? ctx.projectConfig.rules.readme_max_image_kb
      : DEFAULT_MAX_IMAGE_KB;
  const maxAnimatedImageKb =
    typeof ctx.projectConfig.rules?.readme_max_animated_image_kb === "number"
      ? ctx.projectConfig.rules.readme_max_animated_image_kb
      : DEFAULT_MAX_ANIMATED_IMAGE_KB;

  const raw = readFileSync(filePath, "utf8");
  const lines = raw.split("\n");
  const baseDir = dirname(filePath);
  const findings: Finding[] = [];

  // Track fenced code blocks so we don't flag examples inside ```...```
  const inFence = new Array<boolean>(lines.length).fill(false);
  let fenced = false;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      fenced = !fenced;
      inFence[i] = true;
    } else {
      inFence[i] = fenced;
    }
  }

  // 1. Header intro word cap (<= 25 words) + eyebrow check before H1
  let h1Index = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (inFence[i]) continue;
    const line = lines[i] ?? "";
    if (/^#\s+/.test(line) || /<h1[\s>]/i.test(line)) {
      h1Index = i;
      break;
    }
    const trimmed = line.trim();
    if (
      trimmed.length >= 4 &&
      trimmed.length <= 48 &&
      !/^<picture|^<source|^<img|^!\[|^<div|^<\/div|^<p align/i.test(trimmed) &&
      /^[A-Z0-9][A-Z0-9\s·•|/._-]{2,}$/.test(trimmed)
    ) {
      findings.push({
        severity: "error",
        rule: "readme/no-eyebrow",
        file: filePath,
        line: i + 1,
        message: `uppercase eyebrow line above H1: "${trimmed}"`,
        fix_hint: "Remove eyebrow text above the repository title",
      });
    }
  }

  let introWords = 0;
  if (h1Index >= 0) {
    const introLines: string[] = [];
    for (let i = h1Index + 1; i < lines.length; i += 1) {
      if (inFence[i]) break;
      const trimmed = (lines[i] ?? "").trim();
      if (/^#{2,6}\s+/.test(trimmed) || /^<h[2-6][\s>]/i.test(trimmed)) break;
      if (/^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) break;
      if (trimmed.length === 0) {
        if (introLines.length > 0) break;
        continue;
      }
      // Skip pure image / badge / picture lines when locating the intro sentence
      if (
        /^!\[[^\]]*\]\([^)]*\)$/.test(trimmed) ||
        /^\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)$/.test(trimmed) ||
        /^<\/?(picture|source|img|div|p|br|a)(\s|>|$)/i.test(trimmed)
      ) {
        continue;
      }
      introLines.push(trimmed);
    }
    introWords = countWords(introLines.join(" "));
    if (introWords > DEFAULT_MAX_INTRO_WORDS) {
      findings.push({
        severity: "error",
        rule: "readme/intro-word-cap",
        file: filePath,
        line: h1Index + 2,
        message: `header intro has ${introWords} words (max ${DEFAULT_MAX_INTRO_WORDS})`,
        fix_hint: `Trim the opening intro paragraph to <= ${DEFAULT_MAX_INTRO_WORDS} words`,
      });
    }
  }

  // 2. Eyebrow HTML styles & unslop patterns
  for (let i = 0; i < lines.length; i += 1) {
    if (inFence[i]) continue;
    const line = lines[i] ?? "";
    if (
      (/text-transform\s*:\s*uppercase/i.test(line) && /letter-spacing/i.test(line)) ||
      /class=["'][^"']*\beyebrow\b/i.test(line)
    ) {
      findings.push({
        severity: "error",
        rule: "readme/no-eyebrow",
        file: filePath,
        line: i + 1,
        message: "eyebrow markup or uppercase tracked style detected",
        fix_hint: "Remove eyebrow element",
      });
    }

    for (const pat of UNSLOP_PATTERNS) {
      if (pat.re.test(line)) {
        findings.push({
          severity: "error",
          rule: "readme/unslop",
          file: filePath,
          line: i + 1,
          message: `promotional filler phrase "${pat.label}"`,
          fix_hint: "Replace filler with concrete, verifiable facts",
        });
      }
    }
  }

  // Track which lines are inside <picture> blocks with dark/light media queries
  const pictureBlockRanges: { start: number; end: number; hasThemeMedia: boolean }[] = [];
  const pictureRe = /<picture\b[^>]*>([\s\S]*?)<\/picture>/gi;
  for (const m of raw.matchAll(pictureRe)) {
    const startIdx = m.index ?? 0;
    const endIdx = startIdx + m[0].length;
    const body = m[1] ?? "";
    const hasDark = /prefers-color-scheme:\s*dark/i.test(body);
    const hasLight = /prefers-color-scheme:\s*light/i.test(body);
    pictureBlockRanges.push({
      start: startIdx,
      end: endIdx,
      hasThemeMedia: hasDark || hasLight,
    });
  }

  const lineOffsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineOffsets.push(offset);
    offset += line.length + 1;
  }

  const isInsideThemedPicture = (charPos: number): boolean =>
    pictureBlockRanges.some((r) => charPos >= r.start && charPos <= r.end && r.hasThemeMedia);

  const checkLocalAsset = (rawRef: string, lineNum: number, isImage: boolean, charPos: number): void => {
    if (isExternalOrAnchor(rawRef)) return;
    const cleaned = cleanLocalRef(rawRef);
    if (!cleaned) return;
    const absPath = resolve(baseDir, cleaned);
    if (!existsSync(absPath)) {
      findings.push({
        severity: "error",
        rule: "readme/broken-link",
        file: filePath,
        line: lineNum,
        message: `broken local ${isImage ? "image" : "link"} path: "${cleaned}"`,
        fix_hint: "Fix the relative path or add the missing file",
      });
      return;
    }

    const ext = extname(absPath).toLowerCase();
    if (isImage && IMAGE_EXTS.has(ext)) {
      const sizeKb = statSync(absPath).size / 1024;
      const animated = isAnimatedImage(absPath, ext);
      const limitKb = animated ? maxAnimatedImageKb : maxImageKb;
      if (sizeKb > limitKb) {
        findings.push({
          severity: "error",
          rule: "readme/image-kb-budget",
          file: filePath,
          line: lineNum,
          message: `local ${animated ? "animated " : ""}image "${cleaned}" is ${Math.round(sizeKb)} KB (max ${limitKb} KB)`,
          fix_hint: animated
            ? "Reduce FPS, duration, or dimensions to fit within the animated media KB budget"
            : "Compress or convert image to WebP to fit within the KB budget",
        });
      }
      if (!isInsideThemedPicture(charPos)) {
        findings.push({
          severity: "warning",
          rule: "readme/theme-picture-pairing",
          file: filePath,
          line: lineNum,
          message: `image "${cleaned}" has no light/dark <picture> prefers-color-scheme pairing`,
          fix_hint: "Wrap image in <picture> with prefers-color-scheme: dark/light <source> elements",
        });
      }
    }
  };

  // 3. Scan Markdown images, Markdown links, HTML <img>, <source>, <a>
  for (let i = 0; i < lines.length; i += 1) {
    if (inFence[i]) continue;
    const line = lines[i] ?? "";
    const lineStart = lineOffsets[i] ?? 0;

    // Markdown images: ![alt](src)
    for (const m of line.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)) {
      const alt = (m[1] ?? "").trim();
      const src = m[2] ?? "";
      const pos = lineStart + (m.index ?? 0);
      if (alt.length === 0) {
        findings.push({
          severity: "error",
          rule: "readme/missing-alt",
          file: filePath,
          line: i + 1,
          message: `missing alt text on Markdown image "${src}"`,
          fix_hint: "Add descriptive alt text inside ![alt](...)",
        });
      }
      checkLocalAsset(src, i + 1, true, pos);
    }

    // Markdown links (non-image): [label](href)
    for (const m of line.matchAll(/(?<!!)\[([^\]]+)\]\(([^)]+)\)/g)) {
      const href = m[2] ?? "";
      checkLocalAsset(href, i + 1, false, lineStart + (m.index ?? 0));
    }

    // HTML <img>
    for (const m of line.matchAll(/<img\b([^>]*)>/gi)) {
      const attrs = m[1] ?? "";
      const srcMatch = attrs.match(/\bsrc=["']([^"']+)["']/i);
      const altMatch = attrs.match(/\balt=["']([^"']*)["']/i);
      const pos = lineStart + (m.index ?? 0);
      if (!altMatch || (altMatch[1] ?? "").trim().length === 0) {
        findings.push({
          severity: "error",
          rule: "readme/missing-alt",
          file: filePath,
          line: i + 1,
          message: `missing or empty alt attribute on <img> (${srcMatch?.[1] ?? "unknown"})`,
          fix_hint: "Provide a non-empty alt attribute on every <img>",
        });
      }
      if (srcMatch?.[1]) {
        checkLocalAsset(srcMatch[1], i + 1, true, pos);
      }
    }

    // HTML <source srcset="...">
    for (const m of line.matchAll(/<source\b([^>]*)>/gi)) {
      const attrs = m[1] ?? "";
      const srcsetMatch = attrs.match(/\bsrcset=["']([^"']+)["']/i);
      if (srcsetMatch?.[1]) {
        const firstUrl = srcsetMatch[1].split(",")[0]?.trim().split(/\s+/)[0] ?? "";
        checkLocalAsset(firstUrl, i + 1, true, lineStart + (m.index ?? 0));
      }
    }

    // HTML <a href="...">
    for (const m of line.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi)) {
      if (m[1]) {
        checkLocalAsset(m[1], i + 1, false, lineStart + (m.index ?? 0));
      }
    }
  }

  const pluginRun = await runLintPlugins({
    context: ctx,
    hook: "readme",
    files: [filePath],
    domSnapshot: null,
  });
  findings.push(...pluginRun.findings);

  return {
    file: filePath,
    strict_public: ctx.strictPublic,
    intro_words: introWords,
    findings,
    plugins: pluginRun.outcomes,
  };
}
