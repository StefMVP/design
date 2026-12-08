import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { selectProfile } from "./context.ts";
import { resolveDesignContext, runLintPlugins } from "./plugins.ts";
import { resolveBudget } from "./profiles.ts";
import type { Finding, PluginOutcome } from "./schemas.ts";

const DEFAULT_MAX_IMAGE_KB = 500;
const DEFAULT_MAX_ANIMATED_IMAGE_KB = 1500;
const MIN_BANNER_WIDTH_PX = 960;
const MIN_BANNER_ASPECT = 1.6;
const MAX_BANNER_ASPECT = 3.2;

function readImageDimensions(
  absPath: string,
  ext: string,
): { readonly width: number; readonly height: number } | null {
  try {
    const buf = readFileSync(absPath);
    if (
      ext === ".png" &&
      buf.length >= 24 &&
      buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (
      ext === ".webp" &&
      buf.length >= 30 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      const chunk = buf.subarray(12, 16).toString("ascii");
      if (chunk === "VP8X" && buf.length >= 30) {
        const w = 1 + buf.readUIntLE(24, 3);
        const h = 1 + buf.readUIntLE(27, 3);
        return { width: w, height: h };
      }
      if (chunk === "VP8 " && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === "VP8L" && buf.length >= 25) {
        const bits = buf.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
    if (
      (ext === ".jpg" || ext === ".jpeg") &&
      buf.length >= 4 &&
      buf[0] === 0xff &&
      buf[1] === 0xd8
    ) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) break;
        const marker = buf[offset + 1] ?? 0;
        if (marker === 0xc0 || marker === 0xc2) {
          return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5) };
        }
        const segLen = buf.readUInt16BE(offset + 2);
        if (segLen < 2) break;
        offset += 2 + segLen;
      }
    }
  } catch {
    return null;
  }
  return null;
}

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

interface ProsePattern {
  readonly re: RegExp;
  readonly label: string;
  readonly fix: string;
}

const UNSLOP_PATTERNS: readonly ProsePattern[] = [
  // AI-tell vocabulary (adapted from DeckKit language lint)
  { re: /\bdelv(e|es|ing)\b/i, label: "delve", fix: "Use 'read', 'inspect', or name the step" },
  { re: /\bleverag(e|es|ing)\b/i, label: "leverage", fix: "Use 'use'" },
  { re: /\butiliz(e|es|ing)\b/i, label: "utilize", fix: "Use 'use'" },
  {
    re: /\bseamless(ly)?\b/i,
    label: "seamless",
    fix: "Say what works directly or omit the adjective",
  },
  { re: /\beffortless(ly)?\b/i, label: "effortless", fix: "State the concrete step or time" },
  { re: /\bholistic\b/i, label: "holistic", fix: "Name the parts" },
  { re: /\bempower(s|ing)?\b/i, label: "empower", fix: "Say who can now do what" },
  {
    re: /\bsupercharg(e|es|ing)\b/i,
    label: "supercharge",
    fix: "State the concrete speedup or feature",
  },
  { re: /\brevolutioniz(e|es|ing)\b/i, label: "revolutionize", fix: "Say what changed" },
  {
    re: /\b(transformative|groundbreaking|game[- ]changing|game changer)\b/i,
    label: "hype superlative",
    fix: "Say what actually changes",
  },
  {
    re: /\b(cutting[- ]edge|bleeding[- ]edge|world[- ]class|best[- ]in[- ]class)\b/i,
    label: "unsupported superlative",
    fix: "Name the technology or benchmark",
  },
  {
    re: /\b(turnkey|bespoke|synerg(y|ies)|paradigm|myriad|plethora|tapestry|unleash)\b/i,
    label: "AI-tell vocabulary",
    fix: "Replace buzzword with a plain word",
  },
  {
    re: /\bblazing(ly)? fast\b/i,
    label: "blazing fast",
    fix: "Give a measured time or drop the cliché",
  },
  // Promotional filler and classic AI cadence templates
  {
    re: /\b(comprehensive solution|one[- ]stop shop|single pane of glass|future[- ]proof)\b/i,
    label: "marketing cliché",
    fix: "Name what the tool covers",
  },
  {
    re: /\b(unlock(s|ing)? (the )?(full )?potential|unlocks? value|elevate your)\b/i,
    label: "promotional filler",
    fix: "Say what becomes possible",
  },
  {
    re: /\b(in today['’]s fast[- ]paced|in the (ever|rapidly)[- ]evolving|in a world where|say goodbye to|look no further)\b/i,
    label: "throat-clearing opener",
    fix: "Delete the preamble and start with what the tool does",
  },
  {
    re: /\b(it(?:'s| is) worth noting that|at the end of the day|moving forward|needless to say|without further ado)\b/i,
    label: "filler transition",
    fix: "Cut the filler phrase and state the point directly",
  },
  {
    re: /\b(built from the ground up|designed to help you|(?:built|designed) with [^.!?\n]{1,40} in mind)\b/i,
    label: "AI framing cliché",
    fix: "State directly what the tool does",
  },
  {
    re: /\bwhether you(?:'re| are)\b[^.!?\n]{1,80}\bor\b/i,
    label: "whether-you're-X-or-Y filler",
    fix: "Cut the audience preamble and state what the tool does",
  },
  {
    re: /\b(?:not\s+(?:just|merely)\s+[^.!?\n]{1,60}(?:,|;|\.)\s*(?:it['’]s|this is|but\b)|(?:isn['’]t|aren['’]t)\s+(?:just|merely)\b|more than just (?:a|an)\s+[a-z-]+)/i,
    label: "negative parallelism ('not just X, it's Y')",
    fix: "Drop the rhetorical contrast and state what it is plainly",
  },
  {
    re: /\b(the (?:backbone|lifeblood|heartbeat|language|currency|connective tissue) of|think of it as)\b/i,
    label: "metaphor cliché",
    fix: "Name the component and mechanism directly",
  },
];

function extractProse(line: string): string {
  const trimmed = line.trim();
  if (trimmed.startsWith(">") || trimmed.startsWith("<!--")) return "";
  return line
    .replace(/`[^`]*`/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, " $1 ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, " $1 ")
    .replace(/<[^>]+>/g, " ");
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif"]);

export interface ReadmeLintResult {
  readonly file: string;
  readonly profile: string;
  readonly strict_public: boolean;
  readonly intro_words: number;
  readonly max_intro_words: number;
  readonly findings: readonly Finding[];
  readonly plugins: readonly PluginOutcome[];
}

function resolveReadmePath(
  target: string,
  cwd: string,
): { readonly filePath: string; readonly repoRoot: string } {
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
  const selected = selectProfile(ctx, "readme-editorial", "readme");
  const budget = resolveBudget(selected.profile);
  const maxIntroWords = budget.maxCopyWords;
  const enforceNoEyebrows = budget.flags.has("no-eyebrows");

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

  // 1. Header intro word cap (from readme-editorial budget) + eyebrow check before H1
  let h1Index = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (inFence[i]) continue;
    const line = lines[i] ?? "";
    if (/^#\s+/.test(line) || /<h1[\s>]/i.test(line)) {
      h1Index = i;
      break;
    }
    if (/^#{2,6}\s+/.test(line) || /<h[2-6][\s>]/i.test(line)) {
      break;
    }
    const trimmed = line.trim();
    if (
      enforceNoEyebrows &&
      trimmed.length >= 4 &&
      trimmed.length <= 48 &&
      !/^<picture|^<source|^<img|^!\[|^<div|^<\/div|^<p[\s>]|^<\/p/i.test(trimmed) &&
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
  let introLineNum = h1Index >= 0 ? h1Index + 2 : 1;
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
  } else {
    // Banner-first HTML READMEs (no # H1): measure the first non-image text paragraph before H2
    const introLines: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (inFence[i]) break;
      const trimmed = (lines[i] ?? "").trim();
      if (/^#{2,6}\s+/.test(trimmed) || /^<h[2-6][\s>]/i.test(trimmed)) break;
      if (/^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) break;
      if (trimmed.length === 0 || /^<\/p>$/i.test(trimmed)) {
        if (introLines.length > 0) break;
        continue;
      }
      const stripped = stripMarkdownForWordCount(trimmed);
      if (stripped.length === 0) continue;
      if (introLines.length === 0) introLineNum = i + 1;
      introLines.push(trimmed);
    }
    introWords = countWords(introLines.join(" "));
  }
  if (introWords > maxIntroWords) {
    findings.push({
      severity: "error",
      rule: "readme/intro-word-cap",
      file: filePath,
      line: introLineNum,
      message: `header intro has ${introWords} words (max ${maxIntroWords})`,
      fix_hint: `Trim the opening intro paragraph to <= ${maxIntroWords} words`,
    });
  }

  // 1b. Badge stack in the header (before the first H2). One status badge is fine.
  {
    let badgeCount = 0;
    let firstBadgeLine = 0;
    for (let i = 0; i < lines.length; i += 1) {
      if (inFence[i]) continue;
      const line = lines[i] ?? "";
      if (/^#{2,6}\s+/.test(line) || /<h[2-6][\s>]/i.test(line)) break;
      const hits = line.match(/(?:img\.shields\.io|badgen\.net|\/badge\.svg)/gi);
      if (hits) {
        if (badgeCount === 0) firstBadgeLine = i + 1;
        badgeCount += hits.length;
      }
    }
    if (badgeCount >= 2) {
      findings.push({
        severity: "error",
        rule: "readme/no-badge-stack",
        file: filePath,
        line: firstBadgeLine,
        message: `${badgeCount} badges in the README header (max 1)`,
        fix_hint:
          "Remove the badge stack; put runtime and platform facts in Quick start and the license in License",
      });
    }
  }

  // 2. Eyebrow HTML styles & unslop patterns
  for (let i = 0; i < lines.length; i += 1) {
    if (inFence[i]) continue;
    const line = lines[i] ?? "";
    if (
      enforceNoEyebrows &&
      ((/text-transform\s*:\s*uppercase/i.test(line) && /letter-spacing/i.test(line)) ||
        /class=["'][^"']*\beyebrow\b/i.test(line))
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

    const proseOnly = extractProse(line);
    if (proseOnly.length > 0) {
      for (const pat of UNSLOP_PATTERNS) {
        const match = proseOnly.match(pat.re);
        if (match) {
          findings.push({
            severity: "error",
            rule: "readme/unslop",
            file: filePath,
            line: i + 1,
            message: `${pat.label}: "${match[0]}"`,
            fix_hint: pat.fix,
          });
        }
      }

      if (
        /(?:\u2014|&mdash;|&#8212;|&#x2014;)/i.test(proseOnly) ||
        /\w\s+(?:\u2013|&ndash;|&#8211;)\s+\w/i.test(proseOnly)
      ) {
        findings.push({
          severity: "error",
          rule: "readme/no-em-dash",
          file: filePath,
          line: i + 1,
          message: "em-dash or spaced en-dash in README prose",
          fix_hint: "Replace dash break with a period, colon, comma, or short sentence",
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

  const checkLocalAsset = (
    rawRef: string,
    lineNum: number,
    isImage: boolean,
    charPos: number,
  ): void => {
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
          fix_hint:
            "Wrap image in <picture> with prefers-color-scheme: dark/light <source> elements",
        });
      }
      if (/banner/i.test(basename(cleaned)) && !animated) {
        const dims = readImageDimensions(absPath, ext);
        if (dims && dims.height > 0) {
          const aspect = dims.width / dims.height;
          if (
            dims.width < MIN_BANNER_WIDTH_PX ||
            aspect < MIN_BANNER_ASPECT ||
            aspect > MAX_BANNER_ASPECT
          ) {
            findings.push({
              severity: "warning",
              rule: "readme/banner-dimensions",
              file: filePath,
              line: lineNum,
              message: `banner "${cleaned}" is ${dims.width}x${dims.height} (ratio ${aspect.toFixed(2)}; expected width >= ${MIN_BANNER_WIDTH_PX}px and aspect ${MIN_BANNER_ASPECT}-${MAX_BANNER_ASPECT})`,
              fix_hint: "Render a wide editorial cover (around 1280x560 at 1x-2x)",
            });
          }
        }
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
    profile: selected.profile.id,
    strict_public: ctx.strictPublic,
    intro_words: introWords,
    max_intro_words: maxIntroWords,
    findings,
    plugins: pluginRun.outcomes,
  };
}
