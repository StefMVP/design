import { launchChromium } from "./browser.ts";
import type { BudgetFlag, ResolvedBudget } from "./profiles.ts";
import { type DomSnapshot, DomSnapshotSchema, type Finding } from "./schemas.ts";
import {
  CAPTION_SLOP_SOURCE,
  collectViewportFindings,
  RAW_UUID_SOURCE,
  RawBrowserEvalSchema,
} from "./ui-rules.ts";

export interface ViewportSpec {
  readonly label: string;
  readonly width: number;
  readonly height: number;
}

export interface BrowserEvalConfig {
  readonly viewportKind: "mobile" | "wide";
  readonly maxHeaderH: number;
  readonly maxFontPx: number;
  readonly minContentW: number;
  readonly maxHues: number;
  readonly maxBtnRatio: number;
  readonly requiredFontFamilies: readonly string[];
  readonly flags: readonly BudgetFlag[];
  readonly slopSrc: string;
  readonly rawIdSrc: string;
}

export function buildBrowserEvalConfig(
  budget: ResolvedBudget,
  vp: ViewportSpec,
): BrowserEvalConfig {
  const viewportKind = vp.width <= 480 || (vp.height <= 450 && vp.width <= 900) ? "mobile" : "wide";
  return {
    viewportKind,
    maxHeaderH: budget.maxHeaderHeightPx,
    maxFontPx: budget.maxFontSizePx,
    minContentW:
      viewportKind === "mobile" || vp.width < budget.minContentWidthPx
        ? 0
        : budget.minContentWidthPx,
    maxHues: budget.maxHueBuckets,
    maxBtnRatio: budget.maxSiblingButtonRatio,
    requiredFontFamilies: [...budget.requiredFontFamilies],
    flags: [...budget.flags],
    slopSrc: CAPTION_SLOP_SOURCE,
    rawIdSrc: RAW_UUID_SOURCE,
  };
}

export function evaluateDomInPage(cfg: BrowserEvalConfig): unknown {
  const slopRe = new RegExp(cfg.slopSrc, "i");
  const rawIdRe = new RegExp(cfg.rawIdSrc, "i");
  const flagSet = new Set<string>(cfg.flags);
  const isMobile = cfg.viewportKind === "mobile";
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
    if (el.getAttribute("aria-hidden") === "true" && el.tagName === "SELECT") {
      return false;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 1 && r.height <= 1) return false;
    const cs = getComputedStyle(el);
    return (
      r.width > 0 &&
      r.height > 0 &&
      cs.visibility !== "hidden" &&
      cs.display !== "none" &&
      Number.parseFloat(cs.opacity) > 0.05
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
        break;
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
      max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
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
        r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
      const deferredLazy = img.loading === "lazy" && !inViewport && !img.complete;
      if (!deferredLazy && (!img.complete || img.naturalWidth === 0)) {
        faults.push(["broken-image", img.getAttribute("src") ?? "img"]);
      }
    }

    if (own && !inCode) {
      const fsPx = Number.parseFloat(cs.fontSize);
      const fw = Number.parseInt(cs.fontWeight, 10) || 400;
      if (fsPx > maxFont) {
        maxFont = fsPx;
        maxFontText = own.slice(0, 32);
      }
      if (
        flagSet.has("no-eyebrows") &&
        own.length > 2 &&
        cs.textTransform === "uppercase" &&
        Number.parseFloat(cs.letterSpacing) > 0.3
      ) {
        faults.push(["eyebrow", `uppercase tracked text "${own.slice(0, 40)}"`]);
      }
      if (flagSet.has("no-caption-slop") && slopRe.test(own)) {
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
      const full = (el instanceof HTMLElement ? el.innerText : (el.textContent ?? "")).trim();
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
        if (m[4] !== undefined && Number.parseFloat(m[4]) < 0.15) continue;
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
  if (flagSet.has("tabular-nums")) {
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
  const headerEls = [...document.querySelectorAll("header, .topbar, .hero, [data-header]")].filter(
    visible,
  );
  const headers = headerEls.map((h) => {
    const r = h.getBoundingClientRect();
    const bgImg = getComputedStyle(h).backgroundImage || "";
    if (r.top < 120 && r.height > cfg.maxHeaderH) {
      faults.push([
        "utility/header-height-cap",
        `header height ${Math.round(r.height)}px > ${cfg.maxHeaderH}px`,
      ]);
    }
    if (
      flagSet.has("no-decorative-header-photo") &&
      /url\(/i.test(bgImg) &&
      !/data:image\/svg/i.test(bgImg)
    ) {
      faults.push([
        "utility/no-decorative-photo",
        "decorative background photo in utility/report header",
      ]);
    }
    return {
      selector:
        h.tagName.toLowerCase() +
        (h.className ? `.${String(h.className).trim().split(/\s+/).join(".")}` : ""),
      top: Math.round(r.top),
      height: Math.round(r.height),
      backgroundImage: bgImg,
    };
  });

  // 3. No equal-weight KPI card row
  if (flagSet.has("no-kpi-card-row")) {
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
          const t = (k instanceof HTMLElement ? k.innerText : (k.textContent ?? "")).trim();
          const hasNum = /\d/.test(t);
          const shortTxt = t.length > 0 && t.length <= 60;
          const cs = getComputedStyle(k);
          const bordered =
            Number.parseFloat(cs.borderTopWidth) > 0 || Number.parseFloat(cs.borderRadius) >= 6;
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
  const isCompactSquareIconButton = (btn: Element, rect: DOMRect): boolean => {
    if (rect.width > 44 || Math.abs(rect.width - rect.height) > 10) return false;
    const visibleText = (btn instanceof HTMLElement ? btn.innerText : (btn.textContent ?? ""))
      .replace(/\s+/g, "")
      .trim();
    return visibleText.length <= 1;
  };
  const isComboboxTrigger = (btn: Element): boolean =>
    btn.getAttribute("role") === "combobox" || btn.getAttribute("aria-haspopup") === "listbox";
  for (const parent of document.querySelectorAll("div, footer, section")) {
    const btns = [...parent.children].filter(
      (c) => c.tagName === "BUTTON" && visible(c) && !isComboboxTrigger(c),
    );
    if (btns.length === 2) {
      const b0 = btns[0];
      const b1 = btns[1];
      if (!b0 || !b1) continue;
      const r0 = b0.getBoundingClientRect();
      const r1 = b1.getBoundingClientRect();
      if (isCompactSquareIconButton(b0, r0) || isCompactSquareIconButton(b1, r1)) {
        continue;
      }
      const w0 = r0.width;
      const w1 = r1.width;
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
  if (!isMobile) {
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

  // 4b2. Filter/control bar pileup (multi-row wrapped filter pills/dropdowns)
  if (flagSet.has("no-filter-pileup")) {
    const scopeRoot = document.querySelector("main") ?? document.body;
    const matchedBars: {
      el: Element;
      rows: number;
      count: number;
      height: number;
      isTablist: boolean;
      samples: string[];
    }[] = [];

    for (const el of scopeRoot.querySelectorAll("div, section, aside, [role=tablist]")) {
      if (!visible(el)) continue;
      if (
        el.closest(
          'dialog, [role="dialog"], [role="alertdialog"], nav, header, footer, table, thead, tbody, form, [role="grid"], [role="listbox"], [role="menu"]',
        )
      ) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width < 240 || rect.height < 68 || rect.height > 320 || rect.top > 760) continue;
      if (
        el.querySelector(
          "table, article, h1, h2, h3, textarea, img, video, canvas, iframe, pre, code",
        )
      ) {
        continue;
      }
      const rawText = (el instanceof HTMLElement ? el.innerText : (el.textContent ?? "")).trim();
      if (rawText.length === 0 || rawText.length > 340) continue;

      const isTablist = el.getAttribute("role") === "tablist";
      // Skip right-hand sidebar/detail rails and stat grids (not page filter bars)
      const vw = window.innerWidth;
      if (!isTablist && rect.left > vw * 0.35 && rect.width < vw * 0.68) continue;
      // Skip containers that merely wrap a clean 1-row [role=tablist] plus a separate action bar
      if (!isTablist) {
        const innerTablist = el.querySelector('[role="tablist"]');
        if (innerTablist) {
          const innerTabs = [...innerTablist.querySelectorAll('[role="tab"], button')].filter(
            visible,
          );
          const tabTops = innerTabs.map((t) => t.getBoundingClientRect().top);
          const tabSpread = tabTops.length > 1 ? Math.max(...tabTops) - Math.min(...tabTops) : 0;
          if (tabSpread <= 16) {
            const nonTabControls = [
              ...el.querySelectorAll(
                'button, select, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), [role="combobox"]',
              ),
            ].filter((c) => visible(c) && !innerTablist.contains(c));
            if (nonTabControls.length < 4) continue;
          }
        }
      }
      // Skip multi-field data entry forms (>=2 non-search inputs)
      const nonSearchInputs = [
        ...el.querySelectorAll(
          'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="search"])',
        ),
      ].filter((inp) => {
        if (!visible(inp)) return false;
        const ph = (inp.getAttribute("placeholder") ?? "").toLowerCase();
        const aria = (inp.getAttribute("aria-label") ?? "").toLowerCase();
        return !ph.includes("search") && !aria.includes("search") && !ph.includes("filter");
      });
      if (nonSearchInputs.length >= 2) continue;
      // Skip intentional CSS Grid numeric stat/guard tile strips (each tile has a prominent number)
      const elCs = getComputedStyle(el);
      if (elCs.display === "grid" && !isTablist) {
        const directBtns = [...el.children].filter((c) => c.tagName === "BUTTON" && visible(c));
        if (
          directBtns.length >= 4 &&
          directBtns.length <= 8 &&
          directBtns.every(
            (b) => /\d+/.test((b.textContent ?? "").trim()) && b.querySelector("b, strong"),
          )
        ) {
          continue;
        }
      }

      const controls = [
        ...el.querySelectorAll(
          'button, select, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), [role="combobox"], [role="tab"]',
        ),
      ].filter((ctrl) => {
        if (!visible(ctrl)) return false;
        if (ctrl.closest('dialog, [role="dialog"], [role="alertdialog"], [role="menu"]')) {
          return false;
        }
        const cr = ctrl.getBoundingClientRect();
        return cr.height >= 20 && cr.height <= 54 && cr.width >= 20;
      });
      // Skip giant heatmap / calendar / matrix button grids (> 24 controls)
      if (controls.length < (isTablist ? 3 : 4) || controls.length > 24) continue;

      const sorted = controls
        .map((ctrl) => ({ ctrl, r: ctrl.getBoundingClientRect() }))
        .sort((a, b) => a.r.top - b.r.top || a.r.left - b.r.left);
      const rows: { top: number; items: typeof sorted }[] = [];
      for (const item of sorted) {
        const last = rows[rows.length - 1];
        if (!last || item.r.top - last.top > 16) {
          rows.push({ top: item.r.top, items: [item] });
        } else {
          last.items.push(item);
        }
      }
      if (rows.length < 2) continue;

      const firstRow = rows[0];
      const lastRow = rows[rows.length - 1];
      if (!firstRow || !lastRow) continue;
      const spanY = lastRow.top - firstRow.top;
      if (spanY < 32) continue;

      const hasMultiControlRow = rows.some((row) => row.items.length >= 2);
      if (!hasMultiControlRow) continue;

      const compactCount = sorted.filter((item) => item.r.width < rect.width * 0.78).length;
      if (compactCount / sorted.length < 0.6) continue;

      const isPileup = isTablist
        ? rows.length >= 2 && controls.length >= 3
        : (rows.length >= 3 && controls.length >= 4) ||
          (rows.length >= 2 && controls.length >= 7 && Math.round(rect.height) >= 76);
      if (!isPileup) continue;

      const samples = sorted.slice(0, 4).map(({ ctrl }) => {
        const t = (
          ctrl.getAttribute("aria-label") ||
          (ctrl instanceof HTMLElement ? ctrl.innerText : (ctrl.textContent ?? ""))
        )
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 22);
        return t ? `"${t}"` : ctrl.tagName.toLowerCase();
      });

      matchedBars.push({
        el,
        rows: rows.length,
        count: controls.length,
        height: Math.round(rect.height),
        isTablist,
        samples,
      });
    }

    // Deduplicate nested containers: keep outermost pure control bar (unless a child is a tablist and parent adds no extra controls).
    const dedupedBars = matchedBars.filter(
      (cand) => !matchedBars.some((other) => other.el !== cand.el && other.el.contains(cand.el)),
    );
    for (const bar of dedupedBars) {
      if (bar.isTablist) {
        faults.push([
          "layout/no-filter-pileup",
          `tablist wrapped onto ${bar.rows} rows (${bar.count} tabs, ${bar.height}px tall: ${bar.samples.join(", ")}); keep tabs on one horizontal scrollable row`,
        ]);
      } else {
        faults.push([
          "layout/no-filter-pileup",
          `filter bar stacked into ${bar.rows} rows (${bar.count} controls, ${bar.height}px tall: ${bar.samples.join(", ")}); collapse overflow filters into a single-row Filters button with active count badge`,
        ]);
      }
    }
  }

  // 4b3. Desktop/laptop/tablet table horizontal overflow (avoid lazy min-width pushing columns offscreen)
  if (flagSet.has("no-desktop-table-overflow") && !isMobile) {
    const scopeRoot = document.querySelector("main") ?? document.body;
    const vw = window.innerWidth;
    for (const tbl of scopeRoot.querySelectorAll("table")) {
      if (!visible(tbl)) continue;
      if (tbl.closest('dialog, [role="dialog"], [role="alertdialog"], [data-wide-matrix="true"]')) {
        continue;
      }
      const tr = tbl.getBoundingClientRect();
      if (tr.width < 200 || tr.height < 40) continue;
      let scroller: Element | null = tbl.parentElement;
      while (scroller && scroller !== document.body) {
        const cs = getComputedStyle(scroller);
        if (
          cs.overflowX === "auto" ||
          cs.overflowX === "scroll" ||
          cs.overflowX === "hidden" ||
          cs.overflowX === "clip"
        ) {
          break;
        }
        scroller = scroller.parentElement;
      }
      const containerW = scroller ? scroller.clientWidth : vw;
      if (containerW <= 0) continue;
      const overflowPx = Math.round(tr.width - containerW);
      if (vw >= 1200 && overflowPx > 28) {
        faults.push([
          "layout/no-desktop-table-overflow",
          `table overflows container by ${overflowPx}px (${Math.round(tr.width)}px vs ${Math.round(containerW)}px); size columns to fit onscreen, compact verbose pills, or fold secondary metadata`,
        ]);
      } else if (vw >= 768 && vw < 1200 && overflowPx > 180 && tr.width > containerW * 1.32) {
        const pctHidden = Math.round((overflowPx / containerW) * 100);
        faults.push([
          "layout/no-desktop-table-overflow",
          `table pushes ${pctHidden}% (${overflowPx}px) offscreen on tablet (${Math.round(tr.width)}px vs ${Math.round(containerW)}px); fold secondary metadata onto sub-lines so key metrics remain visible`,
        ]);
      }
    }
  }

  // 4b4. Mobile above-the-fold chrome budget (keep mobile headers/subheaders/controls compact so work starts near top)
  if (flagSet.has("mobile-above-the-fold") && isMobile && window.innerHeight >= 600) {
    const scopeRoot = document.querySelector("main") ?? document.body;
    const vh = window.innerHeight;
    // Skip modal-open states (where an active dialog overlays the screen) and centered single-card auth/error pages
    const hasOpenDialog = Boolean(
      document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]'),
    );
    const isScrollableWorkspace = document.documentElement.scrollHeight > vh + 80;
    if (!hasOpenDialog && isScrollableWorkspace) {
      // Check A: Oversized multi-line mobile page title / header stack
      for (const h1 of scopeRoot.querySelectorAll("h1")) {
        if (!visible(h1)) continue;
        const hr = h1.getBoundingClientRect();
        if (hr.top > 360) continue;
        const hcs = getComputedStyle(h1);
        const hFont = Number.parseFloat(hcs.fontSize) || 0;
        const hText = (h1.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
        if (hFont >= 22 && hr.height > 54) {
          faults.push([
            "mobile/above-the-fold-chrome",
            `mobile h1 "${hText}" wraps to ${Math.round(hr.height)}px at ${Math.round(hFont)}px; keep mobile page titles compact single-line (<=20px) and hide desktop subheaders on small screens`,
          ]);
          break;
        }
        // Check h1 + immediate subtitle + back-button block height
        const hBlock = h1.closest("header, div");
        if (hBlock && hBlock !== scopeRoot) {
          const br = hBlock.getBoundingClientRect();
          const hasSubCopy = Boolean(hBlock.querySelector("p"));
          const isPureHeadingBlock =
            !hBlock.querySelector("table, input, select, ul, ol") && br.height <= 240;
          if (hasSubCopy && isPureHeadingBlock && br.height > 104) {
            faults.push([
              "mobile/above-the-fold-chrome",
              `mobile heading + subheader block for "${hText}" takes ${Math.round(br.height)}px (>104px); hide verbose desktop subtitle below 640px and keep title compact`,
            ]);
            break;
          }
        }
      }

      // Check B: Primary workspace content pushed too far down below the fold (> 350px on 844px phone)
      let firstWorkTop = Number.POSITIVE_INFINITY;
      const workCandidates = scopeRoot.querySelectorAll(
        'table, [role="table"], ul[aria-label], [data-testid*="table"], [data-testid*="list"], canvas, form',
      );
      for (const el of workCandidates) {
        if (!visible(el)) continue;
        if (el.closest('nav, header, [role="tablist"], [role="dialog"]')) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 80 || r.width < 180) continue;
        if (r.top < firstWorkTop) firstWorkTop = r.top;
      }
      // Also consider primary bordered form/data cards even when a table exists further down the page
      for (const el of scopeRoot.querySelectorAll("section, div")) {
        if (!visible(el)) continue;
        if (el.closest('nav, header, [role="tablist"], [role="dialog"]')) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 160 || r.height > vh * 2.5 || r.width < 260) continue;
        const cs = getComputedStyle(el);
        const hasSurface =
          Number.parseFloat(cs.borderTopWidth) > 0 &&
          cs.backgroundColor !== "rgba(0, 0, 0, 0)" &&
          cs.backgroundColor !== "transparent";
        const inputs = el.querySelectorAll("input, select, textarea, [role=combobox]").length;
        if (hasSurface && inputs >= 2 && r.top < firstWorkTop) {
          firstWorkTop = r.top;
        }
      }
      if (firstWorkTop !== Number.POSITIVE_INFINITY && firstWorkTop > 350) {
        faults.push([
          "mobile/above-the-fold-chrome",
          `primary content starts at y=${Math.round(firstWorkTop)}px (>350px on ${vh}px mobile screen); tighten mobile header/subheader/tabs and collapse stacked filters into a Filters button`,
        ]);
      }
    }
  }

  // 4c. Header logo visible ink height (catch padded SVGs or comically tiny marks)
  for (const el of document.querySelectorAll("header svg, .topbar svg, header img, .topbar img")) {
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

  // 4d. Sibling interactive control overlap inside header, nav, tablist, and toolbar/filter containers
  const overlapContainers = [
    ...document.querySelectorAll(
      'header, nav, [role="toolbar"], [role="tablist"], [class*="toolbar"], [class*="filter"]',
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
      (el instanceof HTMLElement ? el.innerText : (el.textContent ?? ""))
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
        'button, a, select, input, [role="tab"], [role="tablist"], [role="group"]',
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

  // 4d-ii. Tightened overlap check (> 20% of smaller element's area) for tab/button/link siblings
  // inside any tablist or flex container (catches collapsed mobile tab bars where labels stack)
  for (const container of document.querySelectorAll(
    '[role="tablist"], div, ul, nav, section, header, aside',
  )) {
    if (!visible(container)) continue;
    const isTablist = container.getAttribute("role") === "tablist";
    const cDisp = getComputedStyle(container).display;
    const isFlex = cDisp === "flex" || cDisp === "inline-flex";
    if (!isTablist && !isFlex) continue;

    const rawItems: Element[] = isTablist
      ? [...container.querySelectorAll('[role="tab"], button, a')]
      : [...container.children].flatMap((child) => {
          if (child.matches('[role="tab"], button, a')) return [child];
          if (child.tagName === "LI") {
            return [...child.children].filter((gc) => gc.matches('[role="tab"], button, a'));
          }
          return [];
        });

    const items = rawItems
      .filter(visible)
      .map((el) => ({ el, rect: el.getBoundingClientRect() }))
      .filter((item) => item.rect.width > 0 && item.rect.height > 0);
    if (items.length < 2) continue;

    for (let i = 0; i < items.length; i += 1) {
      const a = items[i];
      if (!a) continue;
      for (let j = i + 1; j < items.length; j += 1) {
        const b = items[j];
        if (!b) continue;
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const ox = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
        const oy = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
        if (ox <= 0 || oy <= 0) continue;
        const overlapArea = ox * oy;
        const minArea = Math.min(a.rect.width * a.rect.height, b.rect.width * b.rect.height);
        if (minArea <= 0 || overlapArea / minArea <= 0.2) continue;

        const idA = getElemId(a.el);
        const idB = getElemId(b.el);
        const pairKey = idA < idB ? `${idA}:${idB}` : `${idB}:${idA}`;
        if (seenOverlapPairs.has(pairKey)) continue;
        seenOverlapPairs.add(pairKey);
        const pct = Math.round((overlapArea / minArea) * 100);
        const containerTag = container.tagName.toLowerCase();
        faults.push([
          "layout/no-sibling-overlap",
          `${labelFor(a.el)} overlaps ${labelFor(b.el)} by ${Math.round(ox)}x${Math.round(oy)}px (${pct}% area) inside <${containerTag}>`,
        ]);
      }
    }
  }

  // 4d-iii. Clipped interactive controls & chips inside non-scrollable overflow-x: hidden/clip containers
  const clippedControlSelector =
    'button, a, select, input, [role="tab"], span[class*="chip"], span[class*="pill"], span[class*="badge"], span[class*="tag"]';
  for (const el of document.querySelectorAll(clippedControlSelector)) {
    if (!visible(el)) continue;
    if (el.tagName === "SPAN" && el.closest('button, a, [role="tab"]')) continue;
    const elCs = getComputedStyle(el);
    if (elCs.position === "fixed") continue;
    const elRect = el.getBoundingClientRect();
    if (elRect.width <= 2 || elRect.height <= 2) continue;

    let anc: Element | null = el.parentElement;
    while (anc) {
      const ancCs = getComputedStyle(anc);
      const ox = ancCs.overflowX;
      if (ox === "auto" || ox === "scroll") {
        break;
      }
      if (ox === "hidden" || ox === "clip") {
        const ancRect = anc.getBoundingClientRect();
        if (ancRect.width > 2 && ancRect.height > 2) {
          const overlapsVertically = elRect.bottom > ancRect.top && elRect.top < ancRect.bottom;
          if (overlapsVertically) {
            const borderL = Number.parseFloat(ancCs.borderLeftWidth) || 0;
            const borderR = Number.parseFloat(ancCs.borderRightWidth) || 0;
            const innerLeft = ancRect.left + borderL;
            const innerRight = ancRect.right - borderR;
            const clippedRight = elRect.right > innerRight + 3;
            const clippedLeft = elRect.left < innerLeft - 3;
            if (clippedRight || clippedLeft) {
              const overflowPx = Math.round(
                Math.max(elRect.right - innerRight, innerLeft - elRect.left),
              );
              const side =
                clippedRight && clippedLeft ? "left/right" : clippedRight ? "right" : "left";
              const ancTag = anc.tagName.toLowerCase();
              const ancCls =
                typeof anc.className === "string" && anc.className.trim()
                  ? `.${anc.className.trim().split(/\s+/).slice(0, 2).join(".")}`
                  : "";
              faults.push([
                "layout/no-clipped-controls",
                `control ${labelFor(el)} clipped by ${overflowPx}px on ${side} inside <${ancTag}${ancCls}> (overflow-x: ${ox})`,
              ]);
              break;
            }
          }
        }
      }
      anc = anc.parentElement;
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
            r.top <= 16 && r.height >= 24 && r.height <= 120 && r.width >= window.innerWidth * 0.5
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
            Number.parseFloat(cs.borderBottomWidth) > 0 || el.classList.contains("border-b");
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

  // 4e-ii. Dialog / Drawer / Popover viewport overflow & header close-button overlap
  const dialogSelector =
    '[role="dialog"], [role="alertdialog"], [data-slot="dialog-content"], [data-slot="sheet-content"], [data-radix-popper-content-wrapper]';
  const allVisibleDialogs = [...document.querySelectorAll(dialogSelector)].filter(visible);
  const visibleDialogs = allVisibleDialogs.filter(
    (el) => !allVisibleDialogs.some((other) => other !== el && other.contains(el)),
  );
  const hasScrollableY = (el: Element): boolean => {
    const oy = getComputedStyle(el).overflowY;
    return (oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 2;
  };
  for (const dialog of visibleDialogs) {
    const rect = dialog.getBoundingClientRect();
    const dialogHasScroll =
      hasScrollableY(dialog) ||
      [...dialog.querySelectorAll("*")].some((child) => visible(child) && hasScrollableY(child));

    const overflowLeft = rect.left < -2;
    const overflowRight = rect.right > window.innerWidth + 2;
    const overflowBottom = !dialogHasScroll && rect.bottom > window.innerHeight + 2;

    if (overflowLeft || overflowRight || overflowBottom) {
      const edges: string[] = [];
      if (overflowLeft) edges.push(`left ${Math.round(rect.left)}px`);
      if (overflowRight) {
        edges.push(`right ${Math.round(rect.right)}px > ${window.innerWidth}px`);
      }
      if (overflowBottom) {
        edges.push(`bottom ${Math.round(rect.bottom)}px > ${window.innerHeight}px`);
      }
      faults.push([
        "layout/dialog-viewport-overflow",
        `open dialog/popover extends past viewport (${edges.join(", ")}) without internal scrolling`,
      ]);
    } else if (!dialogHasScroll) {
      const footerButtons = [
        ...dialog.querySelectorAll(
          'footer button, [data-slot="dialog-footer"] button, button[type="submit"], button',
        ),
      ].filter(visible);
      const offscreenBtn = footerButtons.find(
        (btn) => btn.getBoundingClientRect().top >= window.innerHeight - 2,
      );
      if (offscreenBtn) {
        const br = offscreenBtn.getBoundingClientRect();
        faults.push([
          "layout/dialog-viewport-overflow",
          `dialog action button ${labelFor(offscreenBtn)} sits below viewport (top ${Math.round(br.top)}px >= ${window.innerHeight}px) without scrolling`,
        ]);
      }
    }

    const closeButtons = [
      ...dialog.querySelectorAll(
        '[aria-label*="close" i], button[data-slot*="close"], [data-radix-dialog-close]',
      ),
    ].filter(visible);
    const headings = [...dialog.querySelectorAll('h1, h2, h3, [data-slot="dialog-title"]')].filter(
      visible,
    );

    let reportedCloseOverlap = false;
    for (const closeBtn of closeButtons) {
      if (reportedCloseOverlap) break;
      const cr = closeBtn.getBoundingClientRect();
      for (const heading of headings) {
        if (closeBtn.contains(heading) || heading.contains(closeBtn)) continue;
        const hr = heading.getBoundingClientRect();
        const ox = Math.min(cr.right, hr.right) - Math.max(cr.left, hr.left);
        const oy = Math.min(cr.bottom, hr.bottom) - Math.max(cr.top, hr.top);
        if (ox >= 4 && oy >= 4) {
          faults.push([
            "layout/dialog-header-close-overlap",
            `dialog close button ${labelFor(closeBtn)} overlaps heading ${labelFor(heading)} by ${Math.round(ox)}x${Math.round(oy)}px`,
          ]);
          reportedCloseOverlap = true;
          break;
        }
      }
    }
  }

  // 4f. Structural product taste checks: no-left-sidebar and required-font-family
  if (flagSet.has("no-left-sidebar") && window.innerWidth >= 768) {
    const minSidebarHeight = Math.min(window.innerHeight * 0.5, 420);
    const navCandidates = [...document.querySelectorAll('aside, nav, [role="navigation"]')].filter(
      visible,
    );
    for (const nav of navCandidates) {
      const r = nav.getBoundingClientRect();
      if (r.left > 24 || r.width < 140 || r.width > 340 || r.height < minSidebarHeight) {
        continue;
      }
      const isNavElement = nav.tagName === "NAV" || nav.getAttribute("role") === "navigation";
      const insideMain = Boolean(nav.closest("main"));
      if (insideMain && r.top > 96 && !isNavElement) {
        continue;
      }
      const items = [...nav.querySelectorAll('a, button, [role="link"], [role="menuitem"]')].filter(
        visible,
      );
      if (items.length < 3) continue;
      const distinctRows = new Set(
        items.map((el) => Math.round(el.getBoundingClientRect().top / 16)),
      );
      if (distinctRows.size >= 3) {
        const cls =
          typeof nav.className === "string" && nav.className.trim()
            ? `.${nav.className.trim().split(/\s+/).slice(0, 2).join(".")}`
            : "";
        faults.push([
          "layout/no-left-sidebar",
          `vertical left-rail sidebar <${nav.tagName.toLowerCase()}${cls}> (${Math.round(r.width)}x${Math.round(r.height)}px, ${items.length} nav items) detected; use compact top navigation instead`,
        ]);
        break;
      }
    }
  }

  if (cfg.requiredFontFamilies.length > 0) {
    const allowed = cfg.requiredFontFamilies.map((f) => f.trim().toLowerCase()).filter(Boolean);
    if (allowed.length > 0) {
      const targets: Element[] = [];
      if (document.body && visible(document.body) && bodyText.length > 0) {
        targets.push(document.body);
      }
      for (const h of document.querySelectorAll("h1, h2, h3")) {
        if (visible(h) && (h.textContent ?? "").trim().length > 0) {
          targets.push(h);
        }
      }
      const mismatched: string[] = [];
      const seenMismatch = new Set<string>();
      for (const el of targets) {
        const ff = getComputedStyle(el).fontFamily || "";
        const lower = ff.toLowerCase();
        const ok = allowed.some((req) => lower.includes(req));
        if (!ok) {
          const tag = el.tagName.toLowerCase();
          const key = `${tag}:${ff}`;
          if (!seenMismatch.has(key)) {
            seenMismatch.add(key);
            mismatched.push(`<${tag}> "${ff.slice(0, 64)}"`);
          }
        }
      }
      if (mismatched.length > 0) {
        faults.push([
          "typography/required-font-family",
          `font family mismatch on ${mismatched.slice(0, 3).join(", ")} (expected one of: ${cfg.requiredFontFamilies.join(", ")})`,
        ]);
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
  if (flagSet.has("require-structural-visual") && bigVisuals.length === 0) {
    faults.push([
      "report/requires-visual",
      "no structural diagram, chart, or annotated visual (>=260x90) found",
    ]);
  }

  // 6. Overflow + hue budget
  const de = document.documentElement;
  if (de.scrollWidth > de.clientWidth + 1) {
    faults.push(["overflow-x", `scrollWidth ${de.scrollWidth} > clientWidth ${de.clientWidth}`]);
  }
  if (hues.size > cfg.maxHues) {
    faults.push(["color-budget", `${hues.size} chromatic hue buckets > max ${cfg.maxHues}`]);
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
    const sourceEl = v.querySelector("source[src]");
    const src = v.getAttribute("src") ?? sourceEl?.getAttribute("src") ?? "";
    return {
      src,
      playsinline: v.hasAttribute("playsinline"),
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
}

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

      const evalCfg = buildBrowserEvalConfig(budget, vp);
      const rawEval: unknown = await page.evaluate(evaluateDomInPage, evalCfg);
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

      const viewportTag = viewports.length > 1 ? `[${vp.label} ${vp.width}x${vp.height}] ` : "";
      const { hasHttpError } = collectViewportFindings({
        url,
        fileLabel,
        viewportTag,
        navStatus,
        consoleErrors,
        networkErrors,
        parsedEval,
        seenKeys,
        allFindings,
      });

      await ctx.close();
      if (hasHttpError) {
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
        label:
          options.viewportWidth <= 480
            ? "mobile"
            : options.viewportHeight <= 450 && options.viewportWidth <= 900
              ? "mobile-landscape"
              : options.viewportWidth <= 900
                ? "tablet"
                : options.viewportWidth <= 1120
                  ? "tablet-landscape"
                  : options.viewportWidth <= 1360
                    ? "laptop"
                    : "desktop",
        width: options.viewportWidth,
        height: options.viewportHeight,
      },
    ],
  });
}
