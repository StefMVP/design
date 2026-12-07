import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { launchChromium } from "./browser.ts";
import { selectProfile } from "./context.ts";
import {
  compositeOver,
  contrastRatio,
  parseCssColor,
  requiredContrastRatio,
  type RgbaColor,
} from "./contrast.ts";
import { resolveDesignContext, runLintPlugins } from "./plugins.ts";
import { resolveBudget, VIEWPORT_DIMENSIONS, type ResolvedBudget } from "./profiles.ts";
import {
  DomSnapshotSchema,
  type DomSnapshot,
  type Finding,
  type PluginOutcome,
  type ViewportPreset,
} from "./schemas.ts";

const CAPTION_SLOP_SOURCE =
  "\\b(bars show|fix the .+ to unblock|click (any|a|to)|use this (panel|page|view|tool)|this (panel|page|table|chart|view) (shows|lists|displays)|needs you|here you can|\\d+ in \\d+ files and \\d+ image)\\b";

const RAW_UUID_SOURCE =
  "\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b";

type LintTarget =
  | { readonly kind: "url"; readonly url: string; readonly repoRoot: string; readonly display: string }
  | { readonly kind: "html-file"; readonly filePath: string; readonly url: string; readonly repoRoot: string }
  | { readonly kind: "source-dir"; readonly dirPath: string; readonly htmlPath: string | null; readonly repoRoot: string };

const RawContrastSampleSchema = z.object({
  text: z.string(),
  color: z.string(),
  bgStack: z.array(z.string()),
  overBgImage: z.boolean().default(false),
  fontSizePx: z.number(),
  fontWeight: z.number(),
});

const RawBrowserEvalSchema = z.object({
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
      controls: z.boolean(),
      hasSpeedSelector: z.boolean(),
      speedOptions: z.array(z.string()),
    }),
  ),
});

export interface UiLintResult {
  readonly target: string;
  readonly profile: string;
  readonly viewports: readonly string[];
  readonly strict_public: boolean;
  readonly snapshot: DomSnapshot | null;
  readonly findings: readonly Finding[];
  readonly plugins: readonly PluginOutcome[];
}

function classifyTarget(target: string, cwd: string): LintTarget {
  if (/^https?:\/\//i.test(target) || /^file:\/\//i.test(target)) {
    return { kind: "url", url: target, repoRoot: cwd, display: target };
  }
  const abs = resolve(cwd, target);
  if (!existsSync(abs)) {
    throw new Error(`Target does not exist: ${abs}`);
  }
  const st = statSync(abs);
  if (st.isDirectory()) {
    const idx = join(abs, "index.html");
    const distIdx = join(abs, "dist", "index.html");
    const htmlPath = existsSync(idx) ? idx : existsSync(distIdx) ? distIdx : null;
    return { kind: "source-dir", dirPath: abs, htmlPath, repoRoot: abs };
  }
  return {
    kind: "html-file",
    filePath: abs,
    url: pathToFileURL(abs).href,
    repoRoot: dirname(abs),
  };
}

const STATIC_SLOP_RE =
  /\b(this (panel|page|table|chart|view|section|card|tab) (shows|lists|compares|displays|contains)|here (we|you) (can )?(see|compare|show)|below (is|are|you)|lets you|allows you to|use this (panel|page|table|view))\b/i;
const STRING_LITERAL_RE = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
const JSX_TEXT_RE = />([^<>]*)</g;
const CSS_RULE_RE = /([^{}]+)\{([^{}]*)\}/g;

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

function runStaticDirChecks(dirPath: string): Finding[] {
  const findings: Finding[] = [];
  const skipDirs = new Set(["node_modules", ".git", "dist", "build", ".next"]);
  const rawIdRe = new RegExp(RAW_UUID_SOURCE, "i");

  function walk(current: string): void {
    for (const entry of readdirSync(current).sort()) {
      if (skipDirs.has(entry)) continue;
      const full = join(current, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      const ext = extname(full).toLowerCase();
      if (ext === ".tsx" || ext === ".jsx" || ext === ".html") {
        const text = readFileSync(full, "utf8");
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
              file: full,
              line: i + 1,
              message: `${middots} middots in one line: ${trimmed.slice(0, 90)}`,
            });
          }
          if (/\.join\(\s*['"`]\s*[·|]\s*['"`]\s*\)/.test(line)) {
            findings.push({
              severity: "error",
              rule: "middot-dump",
              file: full,
              line: i + 1,
              message: `separator join builds an unbounded dump: ${trimmed.slice(0, 90)}`,
            });
          }
          const pipes = (visibleText.match(/(?<!\|)\s\|\s(?!\|)/g) ?? []).length;
          if (pipes >= 3) {
            findings.push({
              severity: "error",
              rule: "pipe-dump",
              file: full,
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
              file: full,
              line: i + 1,
              message: `eyebrow kicker class in markup: ${trimmed.slice(0, 90)}`,
              fix_hint: "Remove eyebrow label and let heading hierarchy carry context",
            });
          }
          if (STATIC_SLOP_RE.test(visibleText)) {
            findings.push({
              severity: "error",
              rule: "copy/no-caption-slop",
              file: full,
              line: i + 1,
              message: `explanatory filler copy: ${trimmed.slice(0, 90)}`,
            });
          }
          if (/<Panel\s+[^>]*title="[^"]*\([^)]{10,}\)/.test(line)) {
            findings.push({
              severity: "error",
              rule: "parenthetical-title",
              file: full,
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
                file: full,
                line: i + 1,
                message: `raw internal ID in visible text: ${trimmed.slice(0, 90)}`,
              });
            }
          }
        }
      } else if (ext === ".css") {
        const rawCss = readFileSync(full, "utf8");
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
              file: full,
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
                file: full,
                line: ln,
                message: `uppercase + tracking micro-kicker: ${sel.slice(0, 60)}`,
              });
            }
          }
        }
      }
    }
  }

  walk(dirPath);
  return findings;
}

function evaluateContrastSamples(
  samples: readonly z.infer<typeof RawContrastSampleSchema>[],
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

export interface ViewportSpec {
  readonly label: string;
  readonly width: number;
  readonly height: number;
}

const VIEWPORT_SCOPED_RULES = new Set([
  "overflow-x",
  "utility/header-height-cap",
  "layout/no-toolbar-wrap",
  "layout/no-sibling-overlap",
  "layout/sibling-button-ratio",
  "layout/logo-min-ink-height",
  "mobile/header-height-cap",
  "mobile/tap-target-size",
  "mobile/sheet-navbar-slice",
]);

export async function runDomLintViewports(options: {
  readonly url: string;
  readonly fileLabel: string;
  readonly profileId: string;
  readonly budget: ResolvedBudget;
  readonly viewports: readonly ViewportSpec[];
  readonly storageState?: string;
}): Promise<{ readonly snapshot: DomSnapshot; readonly findings: readonly Finding[] }> {
  const { url, fileLabel, profileId, budget, viewports, storageState } = options;
  const browser = await launchChromium();
  let primarySnapshot: DomSnapshot | null = null;
  const allFindings: Finding[] = [];
  const seenKeys = new Set<string>();

  try {
    for (const vp of viewports) {
      const consoleErrors: string[] = [];
      const networkErrors: string[] = [];
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: 2,
        ...(storageState ? { storageState } : {}),
      });
      const page = await ctx.newPage();

      page.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push(msg.text().slice(0, 180));
        }
      });
      page.on("pageerror", (err) => {
        consoleErrors.push(String(err).slice(0, 180));
      });
      page.on("requestfailed", (req) => {
        const errText = req.failure()?.errorText ?? "";
        if (!errText.includes("ERR_ABORTED")) {
          networkErrors.push(`${req.url()} ${errText}`.trim());
        }
      });
      page.on("response", (res) => {
        if (res.status() >= 400) {
          networkErrors.push(`${res.status()} ${res.url()}`);
        }
      });

      let navResponse: Awaited<ReturnType<typeof page.goto>> = null;
      try {
        navResponse = await page.goto(url, { waitUntil: "networkidle", timeout: 15000 });
      } catch {
        navResponse = await page.goto(url, { waitUntil: "load", timeout: 25000 });
        await page.waitForTimeout(800);
      }
      await page.waitForTimeout(200);
      const navStatus = navResponse?.status() ?? null;

      const evalCfg = {
        isMobile: vp.width <= 480,
        maxHeaderH: budget.maxHeaderHeightPx,
        maxFontPx: budget.maxFontSizePx,
        minContentW: vp.width <= 480 ? 0 : budget.minContentWidthPx,
        maxHues: budget.maxHueBuckets,
        maxBtnRatio: budget.maxSiblingButtonRatio,
        noKpiRow: budget.flags.has("no-kpi-card-row"),
        noDecoHeaderPhoto: budget.flags.has("no-decorative-header-photo"),
        noCaptionSlop: budget.flags.has("no-caption-slop"),
        reqVisual: budget.flags.has("require-structural-visual"),
        noEyebrows: budget.flags.has("no-eyebrows"),
        checkTabularNums: budget.flags.has("tabular-nums"),
        slopSrc: CAPTION_SLOP_SOURCE,
        rawIdSrc: RAW_UUID_SOURCE,
      };

      const rawEval: unknown = await page.evaluate((cfg) => {
      const slopRe = new RegExp(cfg.slopSrc, "i");
      const rawIdRe = new RegExp(cfg.rawIdSrc, "i");
      const faults: [string, string][] = [];
      const contrastSamples: {
        text: string;
        color: string;
        bgStack: string[];
        overBgImage: boolean;
        fontSizePx: number;
        fontWeight: number;
      }[] = [];

      const visible = (el: Element): boolean => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return (
          r.width > 0 &&
          r.height > 0 &&
          cs.visibility !== "hidden" &&
          cs.display !== "none" &&
          parseFloat(cs.opacity) > 0.05
        );
      };

      const ownText = (el: Element): string =>
        [...el.childNodes]
          .filter((n) => n.nodeType === 3)
          .map((n) => n.textContent ?? "")
          .join("")
          .trim();

      const bgStackFor = (el: Element): { stack: string[]; overBgImage: boolean } => {
        const stack: string[] = [];
        let overBgImage = false;
        let cur: Element | null = el;
        while (cur) {
          const csCur = getComputedStyle(cur);
          const bg = csCur.backgroundColor;
          if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
            stack.push(bg);
          }
          if (stack.length === 0 && csCur.backgroundImage && csCur.backgroundImage !== "none") {
            overBgImage = true;
          }
          cur = cur.parentElement;
        }
        return { stack, overBgImage };
      };

      const rgbToHue = (r: number, g: number, b: number): number | null => {
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const d = max - min;
        if (d < 28 || max === 0 || d / max < 0.22) return null;
        const h =
          max === r
            ? (g - b) / d + (g < b ? 6 : 0)
            : max === g
              ? (b - r) / d + 2
              : (r - g) / d + 4;
        return Math.floor((h * 60) / 30);
      };

      let maxFont = 0;
      let maxFontText = "";
      const hues = new Set<number>();

      // 0. Framework 404 / error page detection
      const bodyText = (document.body?.innerText ?? "").replace(/\s+/g, " ").trim();
      const mainEl = document.querySelector("main");
      const primaryText = mainEl
        ? (mainEl.innerText || mainEl.textContent || "").replace(/\s+/g, " ").trim()
        : bodyText;
      const minimalContent =
        bodyText.length <= 500 || (primaryText.length > 0 && primaryText.length <= 400);
      if (minimalContent) {
        const errorHeadings = [...document.querySelectorAll("h1, h2")]
          .filter(visible)
          .map((h) => (h.textContent ?? "").replace(/\s+/g, " ").trim());
        const docTitle = (document.title ?? "").trim();
        let pageErrorReason: string | null = null;
        if (/\bthis page could not be found\.?/i.test(bodyText)) {
          pageErrorReason = 'rendered framework 404 page ("This page could not be found.")';
        } else if (/\bapplication error:\s*a client-side exception has occurred/i.test(bodyText)) {
          pageErrorReason = "rendered framework client-side error page";
        } else if (bodyText.length <= 200 && /^cannot\s+(get|post|head)\s+\//i.test(bodyText)) {
          pageErrorReason = `rendered HTTP 404 page ("${bodyText.slice(0, 80)}")`;
        } else {
          const codeHeading = errorHeadings.find((t) => /^(403|404|500|502|503)$/.test(t));
          if (codeHeading) {
            pageErrorReason = `rendered HTTP ${codeHeading} error page (<h1>${codeHeading}</h1> with minimal content)`;
          } else {
            const errHeading = errorHeadings.find((t) =>
              /^(404\b.*not found|page not found|not found|internal server error)$/i.test(t),
            );
            if (errHeading) {
              pageErrorReason = `rendered error page ("${errHeading}" with minimal content)`;
            } else if (/^(404|500|502|503)\b.*(not found|error)/i.test(docTitle)) {
              pageErrorReason = `rendered error page (title "${docTitle}" with minimal content)`;
            }
          }
        }
        if (pageErrorReason) {
          faults.push(["page/http-error", pageErrorReason]);
        }
      }

      for (const el of document.querySelectorAll("body *")) {
        if (!visible(el)) continue;
        const cs = getComputedStyle(el);
        const inCode = Boolean(el.closest("code, pre"));
        const own = ownText(el);

        if (el.tagName === "IMG") {
          const img = el as HTMLImageElement;
          const r = img.getBoundingClientRect();
          const inViewport =
            r.bottom > 0 &&
            r.top < window.innerHeight &&
            r.right > 0 &&
            r.left < window.innerWidth;
          const deferredLazy = img.loading === "lazy" && !inViewport && !img.complete;
          if (!deferredLazy && (!img.complete || img.naturalWidth === 0)) {
            faults.push(["broken-image", img.getAttribute("src") ?? "img"]);
          }
        }

        if (own && !inCode) {
          const fsPx = parseFloat(cs.fontSize);
          const fw = parseInt(cs.fontWeight, 10) || 400;
          if (fsPx > maxFont) {
            maxFont = fsPx;
            maxFontText = own.slice(0, 32);
          }
          if (
            cfg.noEyebrows &&
            own.length > 2 &&
            cs.textTransform === "uppercase" &&
            parseFloat(cs.letterSpacing) > 0.3
          ) {
            faults.push(["eyebrow", `uppercase tracked text "${own.slice(0, 40)}"`]);
          }
          if (cfg.noCaptionSlop && slopRe.test(own)) {
            faults.push(["copy/no-caption-slop", `caption slop "${own.slice(0, 60)}"`]);
          }
          const bgInfo = bgStackFor(el);
          contrastSamples.push({
            text: own.slice(0, 60),
            color: cs.color,
            bgStack: bgInfo.stack,
            overBgImage: bgInfo.overBgImage,
            fontSizePx: fsPx,
            fontWeight: fw,
          });
        }

        if (!inCode) {
          const full = (el instanceof HTMLElement ? el.innerText : el.textContent ?? "").trim();
          const isLeafBlock =
            el.children.length === 0 ||
            [...el.children].every((c) => getComputedStyle(c).display.startsWith("inline"));
          if (isLeafBlock && !full.includes("\n")) {
            const dots = (full.match(/·/g) ?? []).length;
            const pipes = (full.match(/\s\|\s/g) ?? []).length;
            if (dots >= 3) {
              faults.push(["middot-dump", `${dots} middots: "${full.slice(0, 80)}"`]);
            }
            if (pipes >= 3) {
              faults.push(["pipe-dump", `${pipes} pipes: "${full.slice(0, 80)}"`]);
            }
          }
        }

        if (el.tagName !== "IMG" && el.tagName !== "VIDEO" && !el.closest("svg")) {
          for (const colorStr of [cs.color, cs.backgroundColor, cs.borderTopColor]) {
            const m = colorStr.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
            if (!m) continue;
            if (m[4] !== undefined && parseFloat(m[4]) < 0.15) continue;
            const bucket = rgbToHue(Number(m[1]), Number(m[2]), Number(m[3]));
            if (bucket !== null) hues.add(bucket);
          }
        }
      }

      // Raw UUID in headers/titles/tabs
      const headerSel =
        "h1, h2, h3, h4, th, [role=tab], option, .ui-kpi-label, .ui-panel-title, .card-title, .section-heading, .ui-page-head";
      for (const el of document.querySelectorAll(headerSel)) {
        if (!visible(el)) continue;
        const t = (el.textContent ?? "").trim();
        if (rawIdRe.test(t)) {
          faults.push(["raw-id", `raw internal ID in header "${t.slice(0, 60)}"`]);
        }
      }

      // Badge density inside cards
      for (const card of document.querySelectorAll("article, .pcard, .card")) {
        if (!visible(card)) continue;
        const pills = card.querySelectorAll(
          ".pcard-cue, .chip-quiet, .note-kind, .media-kind-tag, .badge, .pill",
        );
        if (pills.length > 3) {
          faults.push(["badge-density", `card has ${pills.length} pills/tags (max 3)`]);
        }
      }

      // Tabular nums on KPI / numeric elements
      if (cfg.checkTabularNums) {
        const numEls = [...document.querySelectorAll(".ui-kpi-value, [data-tabular], .num")].filter(
          visible,
        );
        const missing = numEls.filter(
          (k) => !getComputedStyle(k).fontVariantNumeric.includes("tabular-nums"),
        );
        if (missing.length > 0) {
          faults.push(["tabular-nums", `${missing.length} numeric value(s) without tabular-nums`]);
        }
      }

      // 1. Max font size cap
      if (maxFont > cfg.maxFontPx + 0.5) {
        faults.push([
          "utility/max-font-size",
          `${maxFont.toFixed(1)}px ("${maxFontText}") > ${cfg.maxFontPx}px cap`,
        ]);
      }

      // 2. Header height cap + decorative photo ban
      const headerEls = [
        ...document.querySelectorAll("header, .topbar, .hero, [data-header]"),
      ].filter(visible);
      const headers = headerEls.map((h) => {
        const r = h.getBoundingClientRect();
        const bgImg = getComputedStyle(h).backgroundImage || "";
        if (r.top < 120 && r.height > cfg.maxHeaderH) {
          faults.push([
            "utility/header-height-cap",
            `header height ${Math.round(r.height)}px > ${cfg.maxHeaderH}px`,
          ]);
        }
        if (cfg.noDecoHeaderPhoto && /url\(/i.test(bgImg) && !/data:image\/svg/i.test(bgImg)) {
          faults.push([
            "utility/no-decorative-photo",
            "decorative background photo in utility/report header",
          ]);
        }
        return {
          selector: h.tagName.toLowerCase() + (h.className ? `.${String(h.className).trim().split(/\s+/).join(".")}` : ""),
          top: Math.round(r.top),
          height: Math.round(r.height),
          backgroundImage: bgImg,
        };
      });

      // 3. No equal-weight KPI card row
      if (cfg.noKpiRow) {
        for (const parent of document.querySelectorAll("section, main, div")) {
          if (!visible(parent)) continue;
          const kids = [...parent.children].filter(visible);
          if (kids.length >= 3 && kids.length <= 6) {
            const rects = kids.map((k) => k.getBoundingClientRect());
            const r0 = rects[0];
            if (!r0) continue;
            const sameRow = rects.every((r) => Math.abs(r.top - r0.top) < 12);
            const similarW = rects.every((r) => Math.abs(r.width - r0.width) < 30);
            const shortCards = rects.every((r) => r.height >= 48 && r.height <= 130);
            const statLike = kids.every((k) => {
              const t = (k instanceof HTMLElement ? k.innerText : k.textContent ?? "").trim();
              const hasNum = /\d/.test(t);
              const shortTxt = t.length > 0 && t.length <= 60;
              const cs = getComputedStyle(k);
              const bordered =
                parseFloat(cs.borderTopWidth) > 0 || parseFloat(cs.borderRadius) >= 6;
              return hasNum && shortTxt && bordered;
            });
            if (sameRow && similarW && shortCards && statLike) {
              faults.push([
                "utility/no-kpi-card-row",
                `row of ${kids.length} bordered KPI stat cards detected; use compact inline summary strip`,
              ]);
              break;
            }
          }
        }
      }

      // 4. Sibling button ratio
      for (const parent of document.querySelectorAll("div, footer, section")) {
        const btns = [...parent.children].filter((c) => c.tagName === "BUTTON" && visible(c));
        if (btns.length === 2) {
          const b0 = btns[0];
          const b1 = btns[1];
          if (!b0 || !b1) continue;
          const w0 = b0.getBoundingClientRect().width;
          const w1 = b1.getBoundingClientRect().width;
          const ratio = Math.max(w0, w1) / Math.max(1, Math.min(w0, w1));
          if (ratio > cfg.maxBtnRatio) {
            faults.push([
              "layout/sibling-button-ratio",
              `sibling buttons ${Math.round(w0)}px vs ${Math.round(w1)}px (${ratio.toFixed(2)}x > ${cfg.maxBtnRatio}x)`,
            ]);
          }
        }
      }

      // 4b. Single-row toolbar discipline (desktop/tablet) + mobile tap targets / compact header
      if (!cfg.isMobile) {
        for (const bar of document.querySelectorAll(".toolbar, [role=toolbar], .filter-bar")) {
          if (!visible(bar)) continue;
          const barRect = bar.getBoundingClientRect();
          if (barRect.top > 240) continue;
          const kids = [...bar.children].filter(visible);
          if (kids.length >= 2) {
            const tops = kids.map((k) => k.getBoundingClientRect().top);
            const spanY = Math.max(...tops) - Math.min(...tops);
            if (spanY > 18 || barRect.height > 54) {
              faults.push([
                "layout/no-toolbar-wrap",
                `toolbar wrapped onto multiple rows (${Math.round(barRect.height)}px tall, ${Math.round(spanY)}px vertical spread); keep controls on one row and move overflow into a popover`,
              ]);
            }
          }
        }
      } else {
        for (const h of headerEls) {
          const r = h.getBoundingClientRect();
          if (r.top < 120 && r.height > 72) {
            faults.push([
              "mobile/header-height-cap",
              `mobile header height ${Math.round(r.height)}px > 72px (collapse desktop nav links on mobile)`,
            ]);
          }
        }
        const crampedControls: string[] = [];
        for (const ctrl of document.querySelectorAll("main button, main select")) {
          if (!visible(ctrl)) continue;
          const r = ctrl.getBoundingClientRect();
          if (r.height > 0 && r.height < 28) {
            const txt = (ctrl.textContent ?? "").trim().slice(0, 24) || ctrl.tagName.toLowerCase();
            crampedControls.push(`"${txt}" (${Math.round(r.height)}px)`);
          }
        }
        if (crampedControls.length > 0) {
          faults.push([
            "mobile/tap-target-size",
            `${crampedControls.length} mobile control(s) < 28px tall: ${crampedControls.slice(0, 3).join(", ")}`,
          ]);
        }
      }

      // 4c. Header logo visible ink height (catch padded SVGs or comically tiny marks)
      for (const el of document.querySelectorAll(
        "header svg, .topbar svg, header img, .topbar img",
      )) {
        if (!visible(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.top > 100 || rect.left > 280) continue;
        const alt = (el.getAttribute("alt") ?? "").toLowerCase();
        const cls = (typeof el.className === "string" ? el.className : "").toLowerCase();
        const src = (el.getAttribute("src") ?? "").toLowerCase();
        const isLogo =
          Boolean(el.closest(".brand, .brand-logo, .logo, a")) ||
          /logo|brand|wordmark/.test(`${alt} ${cls} ${src}`);
        if (!isLogo) continue;
        if (el.tagName.toLowerCase() === "svg") {
          const svg = el as SVGSVGElement;
          const vb = svg.viewBox?.baseVal;
          let inkH = rect.height;
          if (vb && vb.height > 0) {
            try {
              const bb = svg.getBBox();
              if (bb.height > 0) {
                inkH = rect.height * (bb.height / vb.height);
              }
            } catch {
              // ignore getBBox errors on hidden subtrees
            }
          }
          if (inkH < 18) {
            faults.push([
              "layout/logo-min-ink-height",
              `header logo visible ink height ${inkH.toFixed(1)}px < 18px min (box ${Math.round(rect.height)}px; crop SVG viewBox whitespace or increase size)`,
            ]);
          }
        } else if (el.tagName === "IMG") {
          const img = el as HTMLImageElement;
          let inkH = rect.height;
          if (img.complete && img.naturalWidth > 0 && rect.width > 0 && rect.height > 0) {
            try {
              const cw = Math.max(1, Math.round(rect.width));
              const ch = Math.max(1, Math.round(rect.height));
              const canvas = document.createElement("canvas");
              canvas.width = cw;
              canvas.height = ch;
              const c2d = canvas.getContext("2d");
              if (c2d) {
                c2d.drawImage(img, 0, 0, cw, ch);
                const data = c2d.getImageData(0, 0, cw, ch).data;
                let minY = ch;
                let maxY = -1;
                for (let y = 0; y < ch; y += 1) {
                  for (let x = 0; x < cw; x += 1) {
                    const a = data[(y * cw + x) * 4 + 3] ?? 0;
                    if (a > 24) {
                      if (y < minY) minY = y;
                      if (y > maxY) maxY = y;
                      break;
                    }
                  }
                }
                if (maxY >= minY) {
                  inkH = maxY - minY + 1;
                }
              }
            } catch {
              // Cross-origin image without CORS: fall back to rendered box height.
            }
          }
          if (inkH < 18) {
            faults.push([
              "layout/logo-min-ink-height",
              `header logo visible ink height ${inkH.toFixed(1)}px < 18px min (box ${Math.round(rect.height)}px; trim asset whitespace or increase size)`,
            ]);
          }
        }
      }

      // 4d. Sibling interactive control overlap inside header, nav, and toolbar/filter containers
      const overlapContainers = [
        ...document.querySelectorAll(
          'header, nav, [role="toolbar"], [class*="toolbar"], [class*="filter"]',
        ),
      ].filter(visible);
      const elemIds = new WeakMap<Element, number>();
      let nextElemId = 1;
      const getElemId = (el: Element): number => {
        let id = elemIds.get(el);
        if (id === undefined) {
          id = nextElemId;
          nextElemId += 1;
          elemIds.set(el, id);
        }
        return id;
      };
      const seenOverlapPairs = new Set<string>();
      const labelFor = (el: Element): string => {
        const txt = (
          el.getAttribute("aria-label") ||
          (el instanceof HTMLInputElement ? el.placeholder || el.value : "") ||
          (el instanceof HTMLElement ? el.innerText : el.textContent ?? "")
        )
          .replace(/\s+/g, " ")
          .trim();
        return txt ? `"${txt.slice(0, 28)}"` : el.tagName.toLowerCase();
      };
      const isOverlayIconInInput = (a: Element, ra: DOMRect, b: Element, rb: DOMRect): boolean => {
        let inputRect: DOMRect | null = null;
        let btnEl: Element | null = null;
        let btnRect: DOMRect | null = null;
        if (a.tagName === "INPUT" && b.tagName === "BUTTON") {
          inputRect = ra;
          btnEl = b;
          btnRect = rb;
        } else if (b.tagName === "INPUT" && a.tagName === "BUTTON") {
          inputRect = rb;
          btnEl = a;
          btnRect = ra;
        }
        if (!inputRect || !btnEl || !btnRect) return false;
        const insideInput =
          btnRect.left >= inputRect.left - 4 &&
          btnRect.right <= inputRect.right + 4 &&
          btnRect.top >= inputRect.top - 4 &&
          btnRect.bottom <= inputRect.bottom + 4;
        const isSmallAbs =
          getComputedStyle(btnEl).position === "absolute" &&
          btnRect.width <= 40 &&
          btnRect.height <= 40;
        return insideInput || isSmallAbs;
      };

      for (const container of overlapContainers) {
        const controls = [
          ...container.querySelectorAll(
            'button, a, select, input, [role="tablist"], [role="group"]',
          ),
        ]
          .filter(visible)
          .map((el) => ({ el, rect: el.getBoundingClientRect() }))
          .filter((item) => item.rect.width > 0 && item.rect.height > 0);

        const rawPairs: { i: number; j: number; ox: number; oy: number }[] = [];
        for (let i = 0; i < controls.length; i += 1) {
          const a = controls[i];
          if (!a) continue;
          for (let j = i + 1; j < controls.length; j += 1) {
            const b = controls[j];
            if (!b) continue;
            if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
            if (isOverlayIconInInput(a.el, a.rect, b.el, b.rect)) continue;
            const ox = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
            const oy = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
            if (ox >= 4 && oy >= 4) {
              rawPairs.push({ i, j, ox, oy });
            }
          }
        }

        for (const p of rawPairs) {
          const a = controls[p.i];
          const b = controls[p.j];
          if (!a || !b) continue;
          const superseded = rawPairs.some((other) => {
            if (other === p) return false;
            const oa = controls[other.i];
            const ob = controls[other.j];
            if (!oa || !ob) return false;
            return (
              (a.el.contains(oa.el) && b.el.contains(ob.el)) ||
              (a.el.contains(ob.el) && b.el.contains(oa.el))
            );
          });
          if (superseded) continue;
          const idA = getElemId(a.el);
          const idB = getElemId(b.el);
          const pairKey = idA < idB ? `${idA}:${idB}` : `${idB}:${idA}`;
          if (seenOverlapPairs.has(pairKey)) continue;
          seenOverlapPairs.add(pairKey);
          const containerTag = container.tagName.toLowerCase();
          faults.push([
            "layout/no-sibling-overlap",
            `${labelFor(a.el)} overlaps ${labelFor(b.el)} by ${Math.round(p.ox)}x${Math.round(p.oy)}px inside <${containerTag}>`,
          ]);
        }
      }

      // 4e. Mobile dialog/sheet navbar slice and right-aligned action bar check
      if (window.innerWidth <= 500) {
        const sheets = [
          ...document.querySelectorAll('[role="dialog"], [data-slot="sheet-content"]'),
        ].filter(visible);
        for (const sheet of sheets) {
          const sheetRect = sheet.getBoundingClientRect();
          const coversLowerViewport =
            sheetRect.bottom >= window.innerHeight * 0.6 && sheetRect.height >= 200;
          if (coversLowerViewport) {
            const topNavs = [
              ...document.querySelectorAll("header, nav, .topbar, [data-header]"),
            ].filter((el) => {
              if (!visible(el) || sheet.contains(el) || el.contains(sheet)) return false;
              const r = el.getBoundingClientRect();
              return (
                r.top <= 16 &&
                r.height >= 24 &&
                r.height <= 120 &&
                r.width >= window.innerWidth * 0.5
              );
            });
            const navBottom = topNavs.reduce(
              (acc, el) => Math.max(acc, el.getBoundingClientRect().bottom),
              0,
            );
            if (navBottom > 0 && sheetRect.top > 4 && sheetRect.top < navBottom - 4) {
              faults.push([
                "mobile/sheet-navbar-slice",
                `mobile sheet top (${Math.round(sheetRect.top)}px) slices top navbar (bottom ${Math.round(navBottom)}px); align flush at top (<= 4px) or below navbar (>= ${Math.round(navBottom)}px)`,
              ]);
            }
          }

          const barCandidates = [...sheet.querySelectorAll("div, nav, section, header, ul")].filter(
            (el) => {
              if (!visible(el)) return false;
              const cs = getComputedStyle(el);
              const hasBottomBorder =
                parseFloat(cs.borderBottomWidth) > 0 || el.classList.contains("border-b");
              if (!hasBottomBorder) return false;
              const r = el.getBoundingClientRect();
              return (
                r.top >= sheetRect.top + 20 &&
                r.top <= sheetRect.top + 180 &&
                r.height > 0 &&
                r.height <= 80 &&
                r.width >= sheetRect.width * 0.7
              );
            },
          );
          for (const bar of barCandidates) {
            const barRect = bar.getBoundingClientRect();
            const actions = [...bar.querySelectorAll("a, button")].filter(visible);
            if (actions.length < 2) continue;
            const actionRects = actions.map((a) => a.getBoundingClientRect());
            const minActionLeft = Math.min(...actionRects.map((r) => r.left));
            const maxActionRight = Math.max(...actionRects.map((r) => r.right));
            let minContentLeft = minActionLeft;
            for (const child of bar.querySelectorAll("*")) {
              if (!visible(child)) continue;
              if (ownText(child).length > 0 || child.tagName === "SVG" || child.tagName === "IMG") {
                const cr = child.getBoundingClientRect();
                if (cr.left < minContentLeft) {
                  minContentLeft = cr.left;
                }
              }
            }
            const leftGap = minContentLeft - barRect.left;
            const rightGap = barRect.right - maxActionRight;
            if (leftGap >= 60 && leftGap > rightGap + 16) {
              faults.push([
                "mobile/sheet-navbar-slice",
                `mobile sheet action bar is right-aligned with ${Math.round(leftGap)}px empty space on the left (right gap ${Math.round(rightGap)}px); left-align or distribute sheet actions`,
              ]);
              break;
            }
          }
        }
      }

      // 5. Report min content width & structural visual requirement
      const mains = [
        ...document.querySelectorAll("main, .wrap, .container, article, body > div"),
      ].filter(visible);
      const maxContentWidth = mains.reduce(
        (acc, el) => Math.max(acc, el.getBoundingClientRect().width),
        0,
      );
      if (cfg.minContentW > 0 && maxContentWidth > 0 && maxContentWidth < cfg.minContentW) {
        faults.push([
          "report/min-width",
          `main content width ${Math.round(maxContentWidth)}px < ${cfg.minContentW}px`,
        ]);
      }

      const bigVisuals = [...document.querySelectorAll("svg, canvas, img")].filter((el) => {
        if (!visible(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 260 && r.height >= 90;
      });
      if (cfg.reqVisual && bigVisuals.length === 0) {
        faults.push([
          "report/requires-visual",
          "no structural diagram, chart, or annotated visual (>=260x90) found",
        ]);
      }

      // 6. Overflow + hue budget
      const de = document.documentElement;
      if (de.scrollWidth > de.clientWidth + 1) {
        faults.push([
          "overflow-x",
          `scrollWidth ${de.scrollWidth} > clientWidth ${de.clientWidth}`,
        ]);
      }
      if (hues.size > cfg.maxHues) {
        faults.push([
          "color-budget",
          `${hues.size} chromatic hue buckets > max ${cfg.maxHues}`,
        ]);
      }

      const images = [...document.querySelectorAll("img")].map((img) => {
        const r = img.getBoundingClientRect();
        return {
          src: img.getAttribute("src") ?? "",
          alt: img.getAttribute("alt") ?? "",
          complete: img.complete,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      });

      const videos = [...document.querySelectorAll("video")].map((v) => {
        const container = v.closest("figure, section, div") ?? document.body;
        const selects = [...container.querySelectorAll("select")];
        const speedOptions: string[] = [];
        let hasSpeedSelector = false;
        for (const sel of selects) {
          const opts = [...sel.options].map((o) => o.value || o.textContent || "");
          if (opts.some((o) => /0\.5|1\.5|2/.test(o))) {
            hasSpeedSelector = true;
            speedOptions.push(...opts);
          }
        }
        if (!hasSpeedSelector) {
          const btns = [...container.querySelectorAll("button[data-speed], button[data-rate]")];
          if (btns.length >= 4) {
            hasSpeedSelector = true;
            speedOptions.push(
              ...btns.map((b) => b.getAttribute("data-speed") ?? b.getAttribute("data-rate") ?? ""),
            );
          }
        }
        return {
          controls: v.hasAttribute("controls"),
          hasSpeedSelector,
          speedOptions,
        };
      });

      return {
        faults,
        contrastSamples,
        metrics: {
          maxFontPx: Number(maxFont.toFixed(1)),
          maxFontText,
          hueCount: hues.size,
          scrollWidth: de.scrollWidth,
          clientWidth: de.clientWidth,
          scrollHeight: de.scrollHeight,
          maxContentWidth: Math.round(maxContentWidth),
          bigVisualCount: bigVisuals.length,
        },
        headers,
        images,
        videos,
      };
    }, evalCfg);

      const pageHtml = await page.content();
      const parsedEval = RawBrowserEvalSchema.parse(rawEval);
      const snapshot = DomSnapshotSchema.parse({
        url,
        profile: profileId,
        html: pageHtml,
        viewport: { width: vp.width, height: vp.height },
        metrics: parsedEval.metrics,
        headers: parsedEval.headers,
        images: parsedEval.images,
        videos: parsedEval.videos,
        consoleErrors,
        networkErrors,
      });
      if (!primarySnapshot) {
        primarySnapshot = snapshot;
      }

      const tag = viewports.length > 1 ? `[${vp.label} ${vp.width}x${vp.height}] ` : "";
      const pushFinding = (f: Finding): void => {
        const prefix = VIEWPORT_SCOPED_RULES.has(f.rule) ? tag : "";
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
        pushFinding({
          severity: "error",
          rule,
          file: fileLabel,
          line: 0,
          message,
        });
      }
      for (const cf of evaluateContrastSamples(parsedEval.contrastSamples, fileLabel)) {
        pushFinding(cf);
      }

      await ctx.close();
      if (hasHttpStatusError || hasDomHttpError) {
        break;
      }
    }

    if (!primarySnapshot) {
      throw new Error("No viewports were evaluated");
    }
    return { snapshot: primarySnapshot, findings: allFindings };
  } finally {
    await browser.close();
  }
}

export async function runDomLint(options: {
  readonly url: string;
  readonly fileLabel: string;
  readonly profileId: string;
  readonly budget: ResolvedBudget;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly storageState?: string;
}): Promise<{ readonly snapshot: DomSnapshot; readonly findings: readonly Finding[] }> {
  return runDomLintViewports({
    url: options.url,
    fileLabel: options.fileLabel,
    profileId: options.profileId,
    budget: options.budget,
    storageState: options.storageState,
    viewports: [
      {
        label: options.viewportWidth <= 480 ? "mobile" : options.viewportWidth <= 900 ? "tablet" : "desktop",
        width: options.viewportWidth,
        height: options.viewportHeight,
      },
    ],
  });
}

function resolveViewports(
  explicitViewports: readonly ViewportPreset[] | undefined,
  vw: number | undefined,
  vh: number | undefined,
  budget: ResolvedBudget,
): ViewportSpec[] {
  if (explicitViewports && explicitViewports.length > 0) {
    return explicitViewports.map((label) => ({ label, ...VIEWPORT_DIMENSIONS[label] }));
  }
  if (vw !== undefined || vh !== undefined) {
    const width = vw ?? 1440;
    const height = vh ?? 900;
    const label = width <= 480 ? "mobile" : width <= 900 ? "tablet" : "desktop";
    return [{ label, width, height }];
  }
  return budget.viewports.map((label) => ({ label, ...VIEWPORT_DIMENSIONS[label] }));
}

export async function lintUi(options: {
  readonly target: string;
  readonly cwd: string;
  readonly profile?: string;
  readonly storageState?: string;
  readonly viewports?: readonly ViewportPreset[];
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
  readonly strictPublic: boolean;
}): Promise<UiLintResult> {
  const classified = classifyTarget(options.target, options.cwd);
  const ctx = resolveDesignContext({
    repoRoot: classified.repoRoot,
    strictPublic: options.strictPublic,
  });
  const selected = selectProfile(ctx, options.profile, "ui");
  const budget = resolveBudget(selected.profile);
  const resolvedViewports = resolveViewports(
    options.viewports,
    options.viewportWidth,
    options.viewportHeight,
    budget,
  );

  const findings: Finding[] = [];
  let snapshot: DomSnapshot | null = null;
  let files: string[] = [];

  switch (classified.kind) {
    case "url": {
      const dom = await runDomLintViewports({
        url: classified.url,
        fileLabel: classified.display,
        profileId: selected.profile.id,
        budget,
        viewports: resolvedViewports,
        storageState: options.storageState ? resolve(options.cwd, options.storageState) : undefined,
      });
      snapshot = dom.snapshot;
      findings.push(...dom.findings);
      files = [classified.display];
      break;
    }
    case "html-file": {
      const dom = await runDomLintViewports({
        url: classified.url,
        fileLabel: classified.filePath,
        profileId: selected.profile.id,
        budget,
        viewports: resolvedViewports,
      });
      snapshot = dom.snapshot;
      findings.push(...dom.findings);
      files = [classified.filePath];
      break;
    }
    case "source-dir": {
      findings.push(...runStaticDirChecks(classified.dirPath));
      files = [classified.dirPath];
      if (classified.htmlPath) {
        const dom = await runDomLintViewports({
          url: pathToFileURL(classified.htmlPath).href,
          fileLabel: classified.htmlPath,
          profileId: selected.profile.id,
          budget,
          viewports: resolvedViewports,
        });
        snapshot = dom.snapshot;
        findings.push(...dom.findings);
        files.push(classified.htmlPath);
      }
      break;
    }
    default: {
      const _exhaustive: never = classified;
      return _exhaustive;
    }
  }

  const pluginRun = await runLintPlugins({
    context: ctx,
    hook: "ui",
    files,
    domSnapshot: snapshot,
  });
  findings.push(...pluginRun.findings);

  return {
    target: options.target,
    profile: selected.profile.id,
    viewports: resolvedViewports.map((v) => `${v.label}:${v.width}x${v.height}`),
    strict_public: ctx.strictPublic,
    snapshot,
    findings,
    plugins: pluginRun.outcomes,
  };
}
