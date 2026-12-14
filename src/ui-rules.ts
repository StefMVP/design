import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { z } from "zod";
import {
  compositeOver,
  contrastRatio,
  parseCssColor,
  type RgbaColor,
  requiredContrastRatio,
} from "./contrast.ts";
import type { Finding } from "./schemas.ts";

export const CAPTION_SLOP_SOURCE =
  "\\b(bars show|fix the .+ to unblock|click (any|a|to)|use this (panel|page|view|tool)|this (panel|page|table|chart|view) (shows|lists|displays)|needs you|here you can|\\d+ in \\d+ files and \\d+ image)\\b";

export const RAW_UUID_SOURCE = "\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b";

export const VIEWPORT_SCOPED_RULES = new Set([
  "overflow-x",
  "utility/header-height-cap",
  "layout/no-toolbar-wrap",
  "layout/no-filter-pileup",
  "layout/no-desktop-table-overflow",
  "layout/no-sibling-overlap",
  "layout/no-clipped-controls",
  "layout/sibling-button-ratio",
  "layout/logo-min-ink-height",
  "layout/no-left-sidebar",
  "layout/dialog-viewport-overflow",
  "layout/dialog-header-close-overlap",
  "mobile/header-height-cap",
  "mobile/above-the-fold-chrome",
  "mobile/tap-target-size",
  "mobile/sheet-navbar-slice",
]);

const RULE_FIX_HINTS: Readonly<Record<string, string>> = {
  "layout/no-clipped-controls":
    "Allow controls to wrap, apply min-width: 0, or enable overflow-x: auto instead of clipping interactive controls inside overflow-x: hidden/clip containers",
  "layout/no-filter-pileup":
    "Collapse stacked filter pills, dropdowns, and search controls onto a single compact row using a Filters button (with active-count badge) opening a popover/sheet, or a single-row horizontal scroll strip",
  "layout/no-desktop-table-overflow":
    "Fit table columns within the viewport on desktop/laptop (>=1200px) and keep key metrics visible on tablet by compacting verbose status pills and folding secondary metadata onto sub-lines instead of forcing wide min-width horizontal scroll",
  "mobile/above-the-fold-chrome":
    "Keep mobile page titles single-line (<=20px), hide verbose desktop subtitles below 640px, tighten top control chrome, and collapse stacked filters into a Filters button so primary content starts above the fold (y <= 340px)",
  "layout/no-left-sidebar":
    "Remove the vertical left-rail navigation sidebar and move primary navigation into a compact top bar or command menu",
  "layout/dialog-viewport-overflow":
    "Constrain dialog/popover width and height within the viewport (e.g. max-width: calc(100vw - 32px), max-height: calc(100vh - 32px)) and enable overflow-y: auto on the dialog body",
  "layout/dialog-header-close-overlap":
    "Add right padding to the dialog heading or place the title and close button in a flex row with gap so they never collide",
  "typography/required-font-family":
    "Apply one of the profile's required_font_families to body and heading elements so fallback or marketing fonts do not bleed into product UI",
};

export const RawContrastSampleSchema = z.object({
  text: z.string(),
  color: z.string(),
  bgStack: z.array(z.string()),
  overBgImage: z.boolean().default(false),
  fontSizePx: z.number(),
  fontWeight: z.number(),
});
export type RawContrastSample = z.infer<typeof RawContrastSampleSchema>;

export const RawBrowserEvalSchema = z.object({
  faults: z.array(z.tuple([z.string(), z.string()])),
  contrastSamples: z.array(RawContrastSampleSchema),
  metrics: z.object({
    maxFontPx: z.number(),
    maxFontText: z.string(),
    hueCount: z.number().int().nonnegative(),
    scrollWidth: z.number(),
    clientWidth: z.number(),
    scrollHeight: z.number(),
    maxContentWidth: z.number(),
    bigVisualCount: z.number().int().nonnegative(),
  }),
  headers: z.array(
    z.object({
      selector: z.string(),
      top: z.number(),
      height: z.number(),
      backgroundImage: z.string(),
    }),
  ),
  images: z.array(
    z.object({
      src: z.string(),
      alt: z.string(),
      complete: z.boolean(),
      naturalWidth: z.number(),
      naturalHeight: z.number(),
      width: z.number(),
      height: z.number(),
    }),
  ),
  videos: z.array(
    z.object({
      src: z.string().default(""),
      playsinline: z.boolean().default(false),
      controls: z.boolean(),
      hasSpeedSelector: z.boolean(),
      speedOptions: z.array(z.string()),
    }),
  ),
});
export type RawBrowserEval = z.infer<typeof RawBrowserEvalSchema>;

const STATIC_SLOP_RE =
  /\b(this (panel|page|table|chart|view|section|card|tab) (shows|lists|compares|displays|contains)|here (we|you) (can )?(see|compare|show)|below (is|are|you)|lets you|allows you to|use this (panel|page|table|view))\b/i;
const STRING_LITERAL_RE = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
const JSX_TEXT_RE = />([^<>]*)</g;
const CSS_RULE_RE = /([^{}]+)\{([^{}]*)\}/g;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next"]);

function stripTsxCode(line: string): string {
  const parts: string[] = [];
  for (const m of line.matchAll(STRING_LITERAL_RE)) {
    parts.push(m[0].slice(1, -1));
  }
  const noStr = line.replace(STRING_LITERAL_RE, "");
  for (const m of noStr.matchAll(JSX_TEXT_RE)) {
    if (m[1]) parts.push(m[1]);
  }
  const bare = noStr.replace(/\{[^{}]*\}/g, " ").trim();
  if (bare && !/[<>{}();=]/.test(bare) && !/^[\w.]+:?$/.test(bare)) {
    parts.push(bare);
  }
  return parts.join(" ");
}

function scanMarkupFile(filePath: string, rawIdRe: RegExp, findings: Finding[]): void {
  const text = readFileSync(filePath, "utf8");
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (
      trimmed.startsWith("//") ||
      trimmed.startsWith("*") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("import ")
    ) {
      continue;
    }

    const visibleText = stripTsxCode(line);
    const middots = (visibleText.match(/·/g) ?? []).length;
    if (middots >= 3) {
      findings.push({
        severity: "error",
        rule: "middot-dump",
        file: filePath,
        line: i + 1,
        message: `${middots} middots in one line: ${trimmed.slice(0, 90)}`,
      });
    }
    if (/\.join\(\s*['"`]\s*[·|]\s*['"`]\s*\)/.test(line)) {
      findings.push({
        severity: "error",
        rule: "middot-dump",
        file: filePath,
        line: i + 1,
        message: `separator join builds an unbounded dump: ${trimmed.slice(0, 90)}`,
      });
    }

    const pipes = (visibleText.match(/(?<!\|)\s\|\s(?!\|)/g) ?? []).length;
    if (pipes >= 3) {
      findings.push({
        severity: "error",
        rule: "pipe-dump",
        file: filePath,
        line: i + 1,
        message: `${pipes} pipe separators in one line: ${trimmed.slice(0, 90)}`,
      });
    }
    if (
      /class(?:Name)?=["'][^"']*\beyebrow\b/i.test(line) ||
      /class(?:Name)?=[^>]*\buppercase\b[^>]*\btracking-/.test(line)
    ) {
      findings.push({
        severity: "error",
        rule: "eyebrow",
        file: filePath,
        line: i + 1,
        message: `eyebrow kicker class in markup: ${trimmed.slice(0, 90)}`,
        fix_hint: "Remove eyebrow label and let heading hierarchy carry context",
      });
    }
    if (STATIC_SLOP_RE.test(visibleText)) {
      findings.push({
        severity: "error",
        rule: "copy/no-caption-slop",
        file: filePath,
        line: i + 1,
        message: `explanatory filler copy: ${trimmed.slice(0, 90)}`,
      });
    }
    if (/<Panel\s+[^>]*title="[^"]*\([^)]{10,}\)/.test(line)) {
      findings.push({
        severity: "error",
        rule: "parenthetical-title",
        file: filePath,
        line: i + 1,
        message: `explanatory parenthetical in panel title: ${trimmed.slice(0, 90)}`,
      });
    }

    const noStr = line.replace(STRING_LITERAL_RE, "");
    for (const m of noStr.matchAll(JSX_TEXT_RE)) {
      if (m[1] && rawIdRe.test(m[1])) {
        findings.push({
          severity: "error",
          rule: "raw-id",
          file: filePath,
          line: i + 1,
          message: `raw internal ID in visible text: ${trimmed.slice(0, 90)}`,
        });
      }
    }
  }
}

function scanCssFile(filePath: string, findings: Finding[]): void {
  const rawCss = readFileSync(filePath, "utf8");
  const stripped = rawCss.replace(/\/\*[\s\S]*?\*\//g, (m) =>
    "\n".repeat((m.match(/\n/g) ?? []).length),
  );
  for (const m of stripped.matchAll(CSS_RULE_RE)) {
    const sel = (m[1] ?? "").trim();
    const body = m[2] ?? "";
    const offset = m.index ?? 0;
    const ln = (stripped.slice(0, offset).match(/\n/g) ?? []).length + 1;
    if (/\beyebrow\b/i.test(sel)) {
      findings.push({
        severity: "error",
        rule: "eyebrow",
        file: filePath,
        line: ln,
        message: `eyebrow selector: ${sel.slice(0, 60)}`,
      });
    }
    if (/text-transform:\s*uppercase/i.test(body)) {
      const ls = body.match(/letter-spacing:\s*([0-9.]+)(em|px)/i);
      if (ls && Number(ls[1]) > 0) {
        findings.push({
          severity: "error",
          rule: "eyebrow",
          file: filePath,
          line: ln,
          message: `uppercase + tracking micro-kicker: ${sel.slice(0, 60)}`,
        });
      }
    }
  }
}

export function runStaticDirChecks(dirPath: string): Finding[] {
  const findings: Finding[] = [];
  const rawIdRe = new RegExp(RAW_UUID_SOURCE, "i");

  function walk(current: string): void {
    for (const entry of readdirSync(current).sort()) {
      if (SKIP_DIRS.has(entry)) continue;
      const full = join(current, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      const ext = extname(full).toLowerCase();
      if (ext === ".tsx" || ext === ".jsx" || ext === ".html") {
        scanMarkupFile(full, rawIdRe, findings);
      } else if (ext === ".css") {
        scanCssFile(full, findings);
      }
    }
  }

  walk(dirPath);
  return findings;
}

export function evaluateContrastSamples(
  samples: readonly RawContrastSample[],
  fileLabel: string,
): Finding[] {
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const white: RgbaColor = { r: 255, g: 255, b: 255, a: 1 };

  for (const s of samples) {
    if (s.overBgImage && s.bgStack.length === 0) continue;
    const fg = parseCssColor(s.color);
    if (!fg || fg.a < 0.05) continue;

    // bgStack is ordered from innermost ancestor to outermost (body/html).
    // Composite from outermost over white down to innermost.
    let bg: RgbaColor = white;
    for (let i = s.bgStack.length - 1; i >= 0; i -= 1) {
      const layerRaw = s.bgStack[i];
      if (!layerRaw) continue;
      const layer = parseCssColor(layerRaw);
      if (layer && layer.a > 0) {
        bg = compositeOver(layer, bg);
      }
    }

    const ratio = contrastRatio(fg, bg);
    const minReq = requiredContrastRatio(s.fontSizePx, s.fontWeight);
    if (ratio < minReq - 0.01) {
      const key = `${s.color}|${Math.round(bg.r)},${Math.round(bg.g)},${Math.round(bg.b)}|${minReq}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        severity: "error",
        rule: "wcag/text-contrast",
        file: fileLabel,
        line: 0,
        message: `contrast ${ratio.toFixed(2)}:1 < ${minReq.toFixed(1)}:1 on "${s.text.slice(0, 48)}" (${s.fontSizePx.toFixed(0)}px)`,
        fix_hint: `Increase foreground/background contrast to at least ${minReq.toFixed(1)}:1`,
      });
    }
  }

  return findings;
}

export function collectViewportFindings(options: {
  readonly url: string;
  readonly fileLabel: string;
  readonly viewportTag: string;
  readonly navStatus: number | null;
  readonly consoleErrors: readonly string[];
  readonly networkErrors: readonly string[];
  readonly parsedEval: RawBrowserEval;
  readonly seenKeys: Set<string>;
  readonly allFindings: Finding[];
}): { readonly hasHttpError: boolean } {
  const {
    url,
    fileLabel,
    viewportTag,
    navStatus,
    consoleErrors,
    networkErrors,
    parsedEval,
    seenKeys,
    allFindings,
  } = options;

  const pushFinding = (f: Finding): void => {
    const prefix = VIEWPORT_SCOPED_RULES.has(f.rule) ? viewportTag : "";
    const msg = `${prefix}${f.message}`;
    const key = `${f.rule}|${msg}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    allFindings.push({ ...f, message: msg });
  };

  const hasHttpStatusError = navStatus !== null && navStatus >= 400;
  if (hasHttpStatusError) {
    pushFinding({
      severity: "error",
      rule: "page/http-error",
      file: fileLabel,
      line: 0,
      message: `HTTP ${navStatus} error response for ${url}`,
    });
  }

  for (const msg of consoleErrors) {
    pushFinding({
      severity: "error",
      rule: "console-error",
      file: fileLabel,
      line: 0,
      message: msg,
    });
  }
  for (const msg of networkErrors) {
    pushFinding({
      severity: "error",
      rule: "console-error",
      file: fileLabel,
      line: 0,
      message: `network failure: ${msg}`,
    });
  }

  let hasDomHttpError = false;
  for (const [rule, message] of parsedEval.faults) {
    if (rule === "page/http-error") {
      hasDomHttpError = true;
      if (hasHttpStatusError) continue;
    }
    const fixHint = RULE_FIX_HINTS[rule];
    pushFinding({
      severity: "error",
      rule,
      file: fileLabel,
      line: 0,
      message,
      ...(fixHint ? { fix_hint: fixHint } : {}),
    });
  }

  for (const cf of evaluateContrastSamples(parsedEval.contrastSamples, fileLabel)) {
    pushFinding(cf);
  }

  return { hasHttpError: hasHttpStatusError || hasDomHttpError };
}
