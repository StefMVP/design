import type { BudgetFlag, ResolvedBudget } from "./profiles.ts";
import { RAW_UUID_SOURCE } from "./ui-rules.ts";

export { runDomLint, runDomLintViewports } from "./ui-dom-runner.ts";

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
    rawIdSrc: RAW_UUID_SOURCE,
  };
}

export function evaluateDomInPage(cfg: BrowserEvalConfig): unknown {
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
          'button:not([role="checkbox"]):not([role="radio"]):not([role="switch"]), select, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), [role="combobox"], [role="tab"]',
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

  // 4b3-i. Interactive table column stability (all viewports, all profiles).
  // For tables with >= 4 columns and toggle/select columns (>= 2 rows each):
  // (a) toggle centers in one column must not drift > 2px across rows (an inline badge
  //     pushed one row's checkbox sideways);
  // (b) probe: when some cells of an interactive column carry extra inline content
  //     (badge, tag, spinner, text) and others do not, hide that content for one
  //     layout pass. If any column moves/resizes or a control moves by > 1px, the
  //     columns bounce when that content toggles. The DOM is restored immediately.
  {
    const stableRule = "layout/unstable-table-columns";
    const toggleSel =
      'input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="switch"], [role="radio"], button[aria-pressed]';
    const controlSel = `${toggleSel}, select`;
    const label = (el: Node | null | undefined, fallback: string): string => {
      const txt = (el instanceof HTMLElement ? el.innerText : (el?.textContent ?? ""))
        .replace(/\s+/g, " ")
        .trim();
      return txt ? txt.slice(0, 28) : fallback;
    };
    const stableMsgs: string[] = [];
    for (const table of document.querySelectorAll("table")) {
      if (!visible(table) || table.closest('[data-allow-column-shift="true"]')) continue;
      const bodyRows = [...table.querySelectorAll(":scope > tbody > tr")].filter(
        (r): r is HTMLTableRowElement => r instanceof HTMLTableRowElement && visible(r),
      );
      if (bodyRows.length < 2) continue;
      const colCells = new Map<number, HTMLTableCellElement[]>();
      let colCount = 0;
      for (const row of bodyRows) {
        let ci = 0;
        for (const cell of Array.from(row.cells)) {
          if (cell.colSpan === 1) colCells.set(ci, [...(colCells.get(ci) ?? []), cell]);
          ci += cell.colSpan;
        }
        colCount = Math.max(colCount, ci);
      }
      if (colCount < 4) continue;
      const headRow = table.tHead?.rows[table.tHead.rows.length - 1];
      const headCells: HTMLTableCellElement[] = [];
      if (headRow) {
        for (const cell of Array.from(headRow.cells)) {
          for (let k = 0; k < cell.colSpan; k += 1) headCells.push(cell);
        }
      }
      const colName = (ci: number): string => label(headCells[ci], `column ${ci + 1}`);
      const tableName = `table (${colCount} cols, table-layout: ${getComputedStyle(table).tableLayout})`;
      const singleControl = (cell: Element, sel: string): Element | null => {
        const found = [...cell.querySelectorAll(sel)].filter(visible);
        return found.length === 1 ? (found[0] ?? null) : null;
      };
      // Visible content in the cell that is not the control or one of its ancestors.
      const extrasOf = (cell: Element, ctl: Element): (Element | Text)[] => {
        const extras: (Element | Text)[] = [];
        for (let node: Element = ctl; node !== cell && node.parentElement; ) {
          const parent: Element = node.parentElement;
          for (const sib of Array.from(parent.childNodes)) {
            if (sib === node) continue;
            if (sib instanceof Text && (sib.textContent ?? "").trim()) extras.push(sib);
            else if (sib instanceof Element && visible(sib)) extras.push(sib);
          }
          node = parent;
        }
        return extras;
      };
      const tableLeft = (): number => table.getBoundingClientRect().left;
      const colBoxes = (): { left: number; width: number }[] => {
        const tl = tableLeft();
        return headCells.map((c) => {
          const r = c.getBoundingClientRect();
          return { left: r.left - tl, width: r.width };
        });
      };
      const centerX = (el: Element): number => {
        const r = el.getBoundingClientRect();
        return r.left + r.width / 2 - tableLeft();
      };

      for (const [ci, cells] of [...colCells.entries()].sort((a, b) => a[0] - b[0])) {
        const entries = cells
          .map((cell) => ({ cell, ctl: singleControl(cell, controlSel) }))
          .filter((e): e is { cell: HTMLTableCellElement; ctl: Element } => e.ctl !== null);
        if (entries.length < 2) continue;

        // (a) Toggle center drift across rows (same toggle kind only).
        const byKind = new Map<string, { x: number; row: string }[]>();
        for (const { cell, ctl } of entries) {
          if (!ctl.matches(toggleSel)) continue;
          const kind = `${ctl.tagName}|${ctl.getAttribute("role") ?? ""}|${ctl.getAttribute("type") ?? ""}`;
          const row = label(cell.parentElement?.querySelector("td, th"), "row");
          byKind.set(kind, [...(byKind.get(kind) ?? []), { x: centerX(ctl), row }]);
        }
        for (const points of byKind.values()) {
          if (points.length < 2) continue;
          const sorted = [...points].sort((a, b) => a.x - b.x);
          const lo = sorted[0];
          const hi = sorted[sorted.length - 1];
          if (!lo || !hi || hi.x - lo.x <= 2) continue;
          stableMsgs.push(
            `${tableName} column "${colName(ci)}": control center X drifts ${Math.round(hi.x - lo.x)}px across rows (row "${lo.row}" at ${Math.round(lo.x)}px vs row "${hi.row}" at ${Math.round(hi.x)}px); inline content pushes the control sideways`,
          );
        }

        // (b) Conditional-content probe.
        const withExtras = entries
          .map((e) => ({ ...e, extras: extrasOf(e.cell, e.ctl) }))
          .filter((e) => e.extras.length > 0);
        if (withExtras.length === 0 || withExtras.length === entries.length) continue;
        const colsBefore = colBoxes();
        const ctlBefore = withExtras.map((e) => centerX(e.ctl));
        const restores: (() => void)[] = [];
        for (const { extras } of withExtras) {
          for (const node of extras) {
            if (node instanceof Text) {
              const data = node.data;
              node.data = "";
              restores.push(() => {
                node.data = data;
              });
            } else if (node instanceof HTMLElement || node instanceof SVGElement) {
              const prev = node.style.getPropertyValue("display");
              const prio = node.style.getPropertyPriority("display");
              node.style.setProperty("display", "none", "important");
              restores.push(() => {
                if (prev) node.style.setProperty("display", prev, prio);
                else node.style.removeProperty("display");
              });
            }
          }
        }
        let colsAfter: { left: number; width: number }[] = [];
        let ctlAfter: number[] = [];
        try {
          colsAfter = colBoxes();
          ctlAfter = withExtras.map((e) => centerX(e.ctl));
        } finally {
          for (const restore of restores.reverse()) restore();
        }
        const shifted: string[] = [];
        colsBefore.forEach((b, k) => {
          const a = colsAfter[k];
          if (!a || (k > 0 && headCells[k] === headCells[k - 1])) return;
          const dl = b.left - a.left;
          const dw = b.width - a.width;
          if (Math.abs(dl) > 1 || Math.abs(dw) > 1) {
            shifted.push(
              `"${colName(k)}" ${Math.abs(dw) > 1 ? `width ${dw > 0 ? "+" : ""}${Math.round(dw)}px` : ""}${Math.abs(dw) > 1 && Math.abs(dl) > 1 ? ", " : ""}${Math.abs(dl) > 1 ? `left ${dl > 0 ? "+" : ""}${Math.round(dl)}px` : ""}`,
            );
          }
        });
        const maxCtlShift = ctlBefore.reduce(
          (acc, x, k) => Math.max(acc, Math.abs(x - (ctlAfter[k] ?? x))),
          0,
        );
        if (shifted.length === 0 && maxCtlShift <= 1) continue;
        const sample = label(withExtras[0]?.extras[0], "text");
        const parts = [
          shifted.length > 0 ? `columns ${shifted.slice(0, 4).join("; ")}` : "",
          maxCtlShift > 1 ? `controls shift ${Math.round(maxCtlShift)}px sideways` : "",
        ].filter(Boolean);
        stableMsgs.push(
          `${tableName} column "${colName(ci)}": inline content (e.g. "${sample}") in ${withExtras.length} of ${entries.length} rows bounces layout when it toggles (with vs without it): ${parts.join("; ")}`,
        );
      }
    }
    for (const msg of stableMsgs.slice(0, 6)) faults.push([stableRule, msg]);
  }

  // 4b3-ii. Table cell inline control wrapping (catches multi-digit row numbers / pills wrapping row controls onto 2+ lines)
  if (!isMobile) {
    const scopeRoot = document.querySelector("main") ?? document.body;
    const isRowFlex = (el: Element): boolean => {
      const cs = getComputedStyle(el);
      return (
        (cs.display === "flex" || cs.display === "inline-flex") &&
        (cs.flexDirection === "row" || cs.flexDirection === "row-reverse")
      );
    };
    const isDirectFlowControlInWrapper = (ctrl: Element, wrapper: Element): boolean => {
      let cur: Element | null = ctrl.parentElement;
      while (cur && cur !== wrapper) {
        const cs = getComputedStyle(cur);
        if (
          cs.display === "block" ||
          cs.display === "grid" ||
          cs.display === "table" ||
          cs.display === "list-item" ||
          ((cs.display === "flex" || cs.display === "inline-flex") &&
            cs.flexDirection.startsWith("column"))
        ) {
          return false;
        }
        cur = cur.parentElement;
      }
      return cur === wrapper;
    };

    for (const tbl of scopeRoot.querySelectorAll("table")) {
      if (!visible(tbl) || tbl.closest('[data-allow-cell-wrap="true"]')) continue;
      const rows = [...tbl.querySelectorAll("tbody tr")].filter(visible).slice(0, 120);
      if (rows.length === 0) continue;

      const colStats = new Map<
        number,
        {
          wrappedCount: number;
          firstWrappedRow: number;
          firstWrappedH: number;
          firstWrappedDetail: string;
          singleLineHeights: number[];
        }
      >();

      for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
        const row = rows[rIdx];
        if (!row) continue;
        const rowH = Math.round(row.getBoundingClientRect().height);
        const cells = [...row.children].filter((c) => c.tagName === "TD" && visible(c));
        for (let cIdx = 0; cIdx < cells.length; cIdx += 1) {
          const td = cells[cIdx];
          if (!td || td.closest('[data-allow-cell-wrap="true"]')) continue;
          const allRowWrappers = [td, ...td.querySelectorAll("span, div")].filter(
            (w) => visible(w) && isRowFlex(w) && !w.hasAttribute("data-allow-cell-wrap"),
          );
          const candidateWrappers = allRowWrappers
            .map((w) => {
              const ctrls = [
                ...w.querySelectorAll('button, a[role="button"], select, [role="combobox"]'),
              ]
                .filter((ctrl) => {
                  if (!visible(ctrl) || !isDirectFlowControlInWrapper(ctrl, w)) return false;
                  const cr = ctrl.getBoundingClientRect();
                  return cr.width > 0 && cr.width <= 160 && cr.height > 0 && cr.height <= 36;
                })
                .map((ctrl) => ({ ctrl, rect: ctrl.getBoundingClientRect() }));
              return { w, ctrls };
            })
            .filter((entry) => entry.ctrls.length >= 2);
          if (candidateWrappers.length === 0) continue;
          // Evaluate innermost horizontal control wrappers only
          const leafWrappers = candidateWrappers.filter(
            (cand) =>
              !candidateWrappers.some((other) => other.w !== cand.w && cand.w.contains(other.w)),
          );
          let cellWrapped = false;
          let detail = "";
          for (const { ctrls } of leafWrappers) {
            for (let i = 0; i < ctrls.length && !cellWrapped; i += 1) {
              const a = ctrls[i];
              if (!a) continue;
              for (let j = i + 1; j < ctrls.length; j += 1) {
                const b = ctrls[j];
                if (!b) continue;
                if (b.rect.top >= a.rect.bottom - 2 || a.rect.top >= b.rect.bottom - 2) {
                  cellWrapped = true;
                  const topCtrl = a.rect.top <= b.rect.top ? a.ctrl : b.ctrl;
                  const botCtrl = a.rect.top <= b.rect.top ? b.ctrl : a.ctrl;
                  const topLbl =
                    (topCtrl.getAttribute("aria-label") || topCtrl.textContent || "")
                      .replace(/\s+/g, " ")
                      .trim()
                      .slice(0, 24) || topCtrl.tagName.toLowerCase();
                  const botLbl =
                    (botCtrl.getAttribute("aria-label") || botCtrl.textContent || "")
                      .replace(/\s+/g, " ")
                      .trim()
                      .slice(0, 24) || botCtrl.tagName.toLowerCase();
                  detail = `"${botLbl}" wrapped below "${topLbl}"`;
                  break;
                }
              }
            }
          }
          const stat = colStats.get(cIdx) ?? {
            wrappedCount: 0,
            firstWrappedRow: -1,
            firstWrappedH: 0,
            firstWrappedDetail: "",
            singleLineHeights: [],
          };
          if (cellWrapped) {
            stat.wrappedCount += 1;
            if (stat.firstWrappedRow < 0) {
              stat.firstWrappedRow = rIdx + 1;
              stat.firstWrappedH = rowH;
              stat.firstWrappedDetail = detail;
            }
          } else {
            stat.singleLineHeights.push(rowH);
          }
          colStats.set(cIdx, stat);
        }
      }

      for (const [cIdx, stat] of colStats) {
        if (stat.wrappedCount === 0) continue;
        const heightNote =
          stat.singleLineHeights.length > 0
            ? `, height ${stat.firstWrappedH}px vs ${Math.min(...stat.singleLineHeights)}px on single-line rows`
            : "";
        faults.push([
          "layout/no-table-cell-control-wrap",
          `table col #${cIdx + 1} wrapped inline controls onto 2+ lines in ${stat.wrappedCount} row(s) (e.g. row ${stat.firstWrappedRow}: ${stat.firstWrappedDetail}${heightNote})`,
        ]);
      }
    }

    // 4b3-iii. Table trailing action button vertical alignment (catch variable-width sibling buttons shifting repeated actions like Delete)
    for (const tbl of scopeRoot.querySelectorAll("table")) {
      if (!visible(tbl) || tbl.closest('[data-allow-action-jitter="true"]')) continue;
      const bodyRows = [...tbl.querySelectorAll("tbody tr")].filter(visible).slice(0, 80);
      if (bodyRows.length < 3) continue;
      const colCounts = new Map<number, number>();
      for (const row of bodyRows) {
        const count = [...row.children].filter((c) => c.tagName === "TD" && visible(c)).length;
        if (count >= 2) colCounts.set(count, (colCounts.get(count) ?? 0) + 1);
      }
      let modalCols = 0;
      let modalFreq = 0;
      for (const [cnt, freq] of colCounts) {
        if (freq > modalFreq) {
          modalCols = cnt;
          modalFreq = freq;
        }
      }
      if (modalCols < 2 || modalFreq < 3) continue;

      const labelCoords = new Map<string, { lefts: number[]; rights: number[] }>();
      for (const row of bodyRows) {
        const tds = [...row.children].filter((c) => c.tagName === "TD" && visible(c));
        if (tds.length !== modalCols) continue;
        const lastTd = tds[tds.length - 1];
        if (!lastTd) continue;
        const btns = [...lastTd.querySelectorAll("button, a")]
          .filter(visible)
          .map((el) => ({ el, r: el.getBoundingClientRect() }))
          .filter((item) => item.r.height > 0 && item.r.height <= 44);
        if (btns.length === 0) continue;
        // Skip wrapped multi-line cells (caught by no-table-cell-control-wrap)
        const minTop = Math.min(...btns.map((b) => b.r.top));
        const maxBottom = Math.max(...btns.map((b) => b.r.bottom));
        if (maxBottom - minTop > 48) continue;

        const seenInRow = new Set<string>();
        for (const { el, r } of btns) {
          const lbl = (
            (el instanceof HTMLElement ? el.innerText : (el.textContent ?? "")) ||
            el.getAttribute("aria-label") ||
            el.getAttribute("title") ||
            ""
          )
            .replace(/\s+/g, " ")
            .trim();
          if (!lbl || lbl.length > 28 || seenInRow.has(lbl)) continue;
          seenInRow.add(lbl);
          const entry = labelCoords.get(lbl) ?? { lefts: [], rights: [] };
          entry.lefts.push(r.left);
          entry.rights.push(r.right);
          labelCoords.set(lbl, entry);
        }
      }

      for (const [lbl, coords] of labelCoords) {
        if (coords.lefts.length < 3) continue;
        const minL = Math.min(...coords.lefts);
        const maxL = Math.max(...coords.lefts);
        const minR = Math.min(...coords.rights);
        const maxR = Math.max(...coords.rights);
        const leftSpread = maxL - minL;
        const rightSpread = maxR - minR;
        if (leftSpread > 8 && rightSpread > 8) {
          faults.push([
            "layout/table-action-alignment",
            `table action "${lbl}" shifts horizontally by ${Math.round(leftSpread)}px across ${coords.lefts.length} rows (x=${Math.round(minL)}..${Math.round(maxL)}px); reserve uniform width for variable-width sibling buttons`,
          ]);
        }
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
    const namedLogo =
      Boolean(el.closest(".brand, .brand-logo, .logo")) ||
      /logo|brand|wordmark/.test(`${alt} ${cls} ${src}`);
    // An icon in a nav link (calendar next to "Reviews") is not the brand mark.
    const navIcon = Boolean(el.closest("nav a"));
    const isLogo = namedLogo || (Boolean(el.closest("a")) && !navIcon);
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

  // 4d-iib. In-flow sibling overlap inside horizontal flex & multi-column CSS Grid containers
  // Catches non-interactive badges/pills/headings colliding with adjacent metadata tracks (e.g. grid minmax(0,auto) overflow)
  for (const container of document.querySelectorAll("header, section, div, aside, nav")) {
    if (!visible(container)) continue;
    if (container.closest('svg, [data-allow-overlap="true"]')) continue;
    const cCs = getComputedStyle(container);
    const isGrid =
      (cCs.display === "grid" || cCs.display === "inline-grid") &&
      cCs.gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length >= 2;
    const isHorizFlex =
      (cCs.display === "flex" || cCs.display === "inline-flex") &&
      (cCs.flexDirection === "row" || cCs.flexDirection === "row-reverse");
    if (!isGrid && !isHorizFlex) continue;

    const kids = [...container.children]
      .filter((child) => {
        if (!visible(child)) return false;
        if (child.getAttribute("aria-hidden") === "true") return false;
        const cs = getComputedStyle(child);
        if (cs.position === "absolute" || cs.position === "fixed" || cs.position === "sticky") {
          return false;
        }
        if (cs.pointerEvents === "none" || cs.transform !== "none") return false;
        const ml = Number.parseFloat(cs.marginLeft) || 0;
        const mr = Number.parseFloat(cs.marginRight) || 0;
        const mt = Number.parseFloat(cs.marginTop) || 0;
        const mb = Number.parseFloat(cs.marginBottom) || 0;
        if (ml < -1 || mr < -1 || mt < -1 || mb < -1) return false;
        const r = child.getBoundingClientRect();
        if (r.width < 10 || r.height < 10) return false;
        const hasText = (child.textContent ?? "").trim().length > 0;
        const hasCtrl = Boolean(child.querySelector("button, a, input, select, svg"));
        return hasText || hasCtrl;
      })
      .map((el) => ({ el, rect: el.getBoundingClientRect() }));
    if (kids.length < 2 || kids.length > 12) continue;

    for (let i = 0; i < kids.length; i += 1) {
      const a = kids[i];
      if (!a) continue;
      for (let j = i + 1; j < kids.length; j += 1) {
        const b = kids[j];
        if (!b) continue;
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const ox = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
        const oy = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
        if (ox < 6 || oy < 6) continue;
        const overlapArea = ox * oy;
        const minArea = Math.min(a.rect.width * a.rect.height, b.rect.width * b.rect.height);
        if (minArea <= 0 || overlapArea / minArea < 0.1) continue;

        const idA = getElemId(a.el);
        const idB = getElemId(b.el);
        const pairKey = idA < idB ? `${idA}:${idB}` : `${idB}:${idA}`;
        if (seenOverlapPairs.has(pairKey)) continue;
        seenOverlapPairs.add(pairKey);
        const containerTag = container.tagName.toLowerCase();
        faults.push([
          "layout/no-sibling-overlap",
          `${labelFor(a.el)} overlaps ${labelFor(b.el)} by ${Math.round(ox)}x${Math.round(oy)}px inside <${containerTag}>`,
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

  // 4d-iv. Input placeholder clipping (catches narrow inputs clipping format/time hints like "Enter 09:44")
  {
    const measureCanvas = document.createElement("canvas");
    const measureCtx = measureCanvas.getContext("2d");
    if (measureCtx) {
      const textInputTypes = new Set([
        "",
        "text",
        "search",
        "email",
        "url",
        "tel",
        "number",
        "password",
      ]);
      const seenPlaceholderClips = new Set<string>();
      for (const node of document.querySelectorAll("input[placeholder]")) {
        if (!(node instanceof HTMLInputElement) || !visible(node)) continue;
        if (node.closest('[data-allow-placeholder-clip="true"]')) continue;
        const inputType = (node.getAttribute("type") ?? "").toLowerCase();
        if (!textInputTypes.has(inputType)) continue;
        if (node.value !== "") continue;
        const ph = (node.getAttribute("placeholder") ?? "").trim();
        if (!ph) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 16) continue;
        const cs = getComputedStyle(node);
        const pcs = getComputedStyle(node, "::placeholder");
        const fontStyle = pcs.fontStyle || cs.fontStyle || "normal";
        const fontWeight = pcs.fontWeight || cs.fontWeight || "400";
        const fontSize = pcs.fontSize || cs.fontSize || "14px";
        const fontFamily = pcs.fontFamily || cs.fontFamily || "sans-serif";
        measureCtx.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
        const letterSpacing = Number.parseFloat(pcs.letterSpacing || cs.letterSpacing) || 0;
        const textWidth =
          measureCtx.measureText(ph).width + Math.max(0, ph.length - 1) * letterSpacing;
        const padL = Number.parseFloat(cs.paddingLeft) || 0;
        const padR = Number.parseFloat(cs.paddingRight) || 0;
        const innerW = node.clientWidth - padL - padR;
        if (innerW <= 0) continue;
        if (textWidth > innerW + 3.5) {
          const isLongEllipsized =
            ph.length > 24 &&
            node.clientWidth > 140 &&
            (isMobile || cs.textOverflow === "ellipsis");
          if (isLongEllipsized) continue;
          const clipKey = `${ph}|${Math.round(innerW)}`;
          if (seenPlaceholderClips.has(clipKey) || seenPlaceholderClips.size >= 5) continue;
          seenPlaceholderClips.add(clipKey);
          faults.push([
            "layout/no-placeholder-clip",
            `input placeholder "${ph.slice(0, 32)}" needs ~${Math.round(textWidth)}px inside ${Math.round(innerW)}px inner width`,
          ]);
        }
      }
    }
  }

  // 4d-iv-b. Child squeezed below declared size (all viewports, all profiles)
  // (a) Controls with an explicit CSS width rendered < 90% of it (e.g. 36px icon button
  //     flex-shrunk to 28px inside a 124px grid track).
  // (b) th, pills/badges and td[data-nowrap] whose text is clipped (scrollWidth > clientWidth).
  // (c) td/th[data-nowrap] whose text wraps onto 2+ line boxes.
  {
    const squeezeRule = "layout/child-squeezed-below-declared";
    const squeezeMsgs = new Map<string, number>();
    const pushSqueeze = (msg: string): void => {
      squeezeMsgs.set(msg, (squeezeMsgs.get(msg) ?? 0) + 1);
    };
    const tagSel = (el: Element): string => {
      const tag = el.tagName.toLowerCase();
      const cls =
        typeof el.className === "string" && el.className.trim()
          ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
          : "";
      return `<${tag}${cls}>`;
    };
    const textOf = (el: Element): string => {
      const txt = (
        el.getAttribute("aria-label") ||
        (el instanceof HTMLInputElement ? el.placeholder || el.value : "") ||
        (el instanceof HTMLElement ? el.innerText : (el.textContent ?? ""))
      )
        .replace(/\s+/g, " ")
        .trim();
      return txt ? `"${txt.slice(0, 28)}"` : el.tagName.toLowerCase();
    };
    const optedOut = (el: Element): boolean => Boolean(el.closest('[data-allow-squeeze="true"]'));

    // (a) Collect declared widths from matching CSS rules (media/supports aware).
    const widthRules: { selector: string; value: string }[] = [];
    const collectWidthRules = (rules: CSSRuleList): void => {
      for (const rule of Array.from(rules)) {
        if (rule.type === CSSRule.STYLE_RULE) {
          const styleRule = rule as CSSStyleRule;
          const value = styleRule.style.getPropertyValue("width").trim();
          if (value) widthRules.push({ selector: styleRule.selectorText, value });
          if ("cssRules" in styleRule && styleRule.cssRules?.length) {
            collectWidthRules(styleRule.cssRules);
          }
        } else if (rule.type === CSSRule.MEDIA_RULE) {
          const mediaRule = rule as CSSMediaRule;
          const cond = mediaRule.conditionText || mediaRule.media.mediaText;
          if (!cond || window.matchMedia(cond).matches) collectWidthRules(mediaRule.cssRules);
        } else if (rule.type === CSSRule.SUPPORTS_RULE) {
          const supportsRule = rule as CSSSupportsRule;
          if (!supportsRule.conditionText || CSS.supports(supportsRule.conditionText)) {
            collectWidthRules(supportsRule.cssRules);
          }
        } else if ("cssRules" in rule && rule.cssRules) {
          collectWidthRules(rule.cssRules as CSSRuleList);
        }
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        if (sheet.cssRules) collectWidthRules(sheet.cssRules);
      } catch {
        // Cross-origin stylesheet cannot be read
      }
    }
    // Only absolute lengths (px, rem, em, var(), calc() of those). Relative and
    // intrinsic keywords depend on the container and are not a fixed declaration.
    const nonFixedWidth =
      /%|auto|content|stretch|fill|vw|vh|vi|vb|vmin|vmax|cq|inherit|initial|unset|revert/i;
    const resolveWidthPx = (value: string, host: Element): number | null => {
      if (nonFixedWidth.test(value)) return null;
      const pxMatch = value.match(/^(-?\d*\.?\d+)px$/);
      if (pxMatch) return Number(pxMatch[1]);
      const probe = document.createElement("div");
      probe.style.cssText =
        "position:absolute;visibility:hidden;box-sizing:content-box;padding:0;border:0;height:0;";
      probe.style.width = value;
      if (!probe.style.width) return null;
      (host.parentElement ?? document.body).appendChild(probe);
      const px = probe.getBoundingClientRect().width;
      probe.remove();
      return Number.isFinite(px) && px > 0 ? px : null;
    };
    const declaredWidthPx = (el: Element): number | null => {
      const values: string[] = [];
      if (el instanceof HTMLElement && el.style.width) values.push(el.style.width);
      for (const { selector, value } of widthRules) {
        try {
          if (el.matches(selector)) values.push(value);
        } catch {
          // Ignore selectors the engine cannot match (e.g. vendor pseudo-classes)
        }
      }
      if (values.length === 0) return null;
      let min = Number.POSITIVE_INFINITY;
      for (const v of values) {
        const px = resolveWidthPx(v, el);
        // Any non-fixed width in the cascade makes the declaration ambiguous: skip.
        if (px === null) return null;
        min = Math.min(min, px);
      }
      return Number.isFinite(min) ? min : null;
    };
    const widthApplies = new Set([
      "block",
      "inline-block",
      "flex",
      "inline-flex",
      "grid",
      "inline-grid",
      "flow-root",
    ]);
    const squeezeCandidates =
      'button, [role="button"], a[href], input:not([type="hidden"]), select, svg';
    for (const el of document.querySelectorAll(squeezeCandidates)) {
      if (!visible(el) || optedOut(el)) continue;
      if (el.tagName === "svg" || el.tagName === "SVG") {
        // Icons only count when they are the direct glyph of a control.
        if (!el.parentElement?.closest('button, [role="button"], a[href]')) continue;
      }
      const cs = getComputedStyle(el);
      if (!widthApplies.has(cs.display) && el.tagName.toLowerCase() !== "svg") continue;
      if (cs.position === "fixed" || cs.position === "absolute") continue;
      const declared = declaredWidthPx(el);
      if (declared === null || declared < 12) continue;
      const maxW = cs.maxWidth.endsWith("px") ? Number.parseFloat(cs.maxWidth) : Infinity;
      const minW = cs.minWidth.endsWith("px") ? Number.parseFloat(cs.minWidth) : 0;
      const effective = Math.max(minW, Math.min(declared, maxW));
      const r = el.getBoundingClientRect();
      const borderBox = el instanceof HTMLElement ? el.offsetWidth || r.width : r.width;
      const padBorder =
        (Number.parseFloat(cs.paddingLeft) || 0) +
        (Number.parseFloat(cs.paddingRight) || 0) +
        (Number.parseFloat(cs.borderLeftWidth) || 0) +
        (Number.parseFloat(cs.borderRightWidth) || 0);
      const rendered =
        cs.boxSizing === "border-box" || el.tagName.toLowerCase() === "svg"
          ? borderBox
          : borderBox - padBorder;
      if (rendered >= effective * 0.9) continue;
      const parent = el.parentElement;
      const why = parent ? getComputedStyle(parent).display : "";
      pushSqueeze(
        `control ${textOf(el)} ${tagSel(el)} rendered ${Math.round(rendered)}px wide, below its declared ${Math.round(effective)}px width (${Math.round((rendered / effective) * 100)}%)${parent ? ` inside ${tagSel(parent)} (display: ${why})` : ""}`,
      );
    }

    // (b) Horizontally clipped header / pill / nowrap-cell text.
    const clipCandidates =
      'th, [class*="pill"], [class*="badge"], [data-tone], td[data-nowrap], th[data-nowrap]';
    for (const el of document.querySelectorAll(clipCandidates)) {
      if (!(el instanceof HTMLElement) || !visible(el) || optedOut(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.overflowX === "auto" || cs.overflowX === "scroll") continue;
      if (el.clientWidth <= 0) continue;
      const isCell = el.tagName === "TD" || el.tagName === "TH";
      // Pill/badge matching is for leaf chips only, not wrappers like .pill-row.
      if (!isCell && el.querySelector('[class*="pill"], [class*="badge"], [data-tone]')) continue;
      if (!isCell && cs.display === "block" && el.clientWidth > 320) continue;
      // Ellipsis with a full-text title is intentional truncation.
      if (cs.textOverflow === "ellipsis" && el.title) continue;
      if (!el.innerText.trim()) continue;
      if (el.scrollWidth - el.clientWidth <= 1) continue;
      // scrollWidth also counts end padding, so text that only spills into padding
      // looks clipped. Measure the real content extent against the edge that hides it:
      // content box for ellipsis, padding box for hidden/clip, border box for visible
      // (text past the border box runs into the next column or sibling).
      const range = document.createRange();
      range.selectNodeContents(el);
      const extent = range.getBoundingClientRect();
      range.detach();
      if (extent.width < 1) continue;
      const box = el.getBoundingClientRect();
      const padL = Number.parseFloat(cs.paddingLeft) || 0;
      const padR = Number.parseFloat(cs.paddingRight) || 0;
      const innerL = box.left + el.clientLeft;
      const innerR = innerL + el.clientWidth;
      const clipsAtContent = cs.textOverflow === "ellipsis" && cs.overflowX !== "visible";
      const [limitL, limitR] =
        cs.overflowX === "visible"
          ? [box.left, box.right]
          : clipsAtContent
            ? [innerL + padL, innerR - padR]
            : [innerL, innerR];
      const overflow = Math.max(extent.right - limitR, limitL - extent.left);
      // Visible spill a few px into the neighbour's padding hides nothing.
      if (overflow <= (cs.overflowX === "visible" ? 4 : 1)) continue;
      const kind = isCell ? el.tagName.toLowerCase() : "pill";
      pushSqueeze(
        `${kind} ${textOf(el)} ${tagSel(el)} text clipped by ${Math.round(overflow)}px: needs ${Math.round(extent.width + padL + padR)}px but has ${el.clientWidth}px`,
      );
    }

    // (c) Single-line (data-nowrap) cells that wrap onto 2+ line boxes.
    for (const el of document.querySelectorAll("td[data-nowrap], th[data-nowrap]")) {
      if (!visible(el) || optedOut(el)) continue;
      const range = document.createRange();
      range.selectNodeContents(el);
      const tops = new Set<number>();
      for (const rect of Array.from(range.getClientRects())) {
        if (rect.width < 1 || rect.height < 1) continue;
        tops.add(Math.round(rect.top / 4));
      }
      range.detach();
      if (tops.size < 2) continue;
      pushSqueeze(
        `${el.tagName.toLowerCase()} ${textOf(el)} ${tagSel(el)} marked data-nowrap wraps onto ${tops.size} lines`,
      );
    }

    let squeezeCount = 0;
    for (const [msg, count] of squeezeMsgs) {
      if (squeezeCount >= 8) break;
      squeezeCount += 1;
      faults.push([squeezeRule, count > 1 ? `${msg} (${count} instances)` : msg]);
    }
  }

  // 4d-v. Hit target matches visual button/cell shape (all viewports, all profiles)
  {
    const parseRgba = (colorStr: string): [number, number, number, number] | null => {
      const m = colorStr.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (!m) return null;
      return [
        Number(m[1]),
        Number(m[2]),
        Number(m[3]),
        m[4] !== undefined ? Number.parseFloat(m[4]) : 1,
      ];
    };
    const isTransparentColor = (colorStr: string): boolean => {
      if (!colorStr || colorStr === "transparent" || colorStr === "rgba(0, 0, 0, 0)") return true;
      const parsed = parseRgba(colorStr);
      return !parsed || parsed[3] < 0.05;
    };
    const colorsDiffer = (c1: string, c2: string): boolean => {
      const t1 = isTransparentColor(c1);
      const t2 = isTransparentColor(c2);
      if (t1 && t2) return false;
      if (t1 !== t2) return true;
      const p1 = parseRgba(c1);
      const p2 = parseRgba(c2);
      if (!p1 || !p2) return c1 !== c2;
      return (
        Math.abs(p1[0] - p2[0]) >= 8 ||
        Math.abs(p1[1] - p2[1]) >= 8 ||
        Math.abs(p1[2] - p2[2]) >= 8 ||
        Math.abs(p1[3] - p2[3]) >= 0.08
      );
    };
    const effectiveBgColor = (el: Element | null): string => {
      let cur: Element | null = el;
      while (cur) {
        const bg = getComputedStyle(cur).backgroundColor;
        if (!isTransparentColor(bg)) return bg;
        cur = cur.parentElement;
      }
      return "rgb(255, 255, 255)";
    };
    const hasOwnBg = (cs: CSSStyleDeclaration): boolean =>
      !isTransparentColor(cs.backgroundColor) ||
      (Boolean(cs.backgroundImage) && cs.backgroundImage !== "none");
    const hasVisibleBorder = (cs: CSSStyleDeclaration): boolean => {
      const sides: readonly [string, string, string][] = [
        [cs.borderTopWidth, cs.borderTopStyle, cs.borderTopColor],
        [cs.borderRightWidth, cs.borderRightStyle, cs.borderRightColor],
        [cs.borderBottomWidth, cs.borderBottomStyle, cs.borderBottomColor],
        [cs.borderLeftWidth, cs.borderLeftStyle, cs.borderLeftColor],
      ];
      return sides.some(
        ([w, st, col]) =>
          (Number.parseFloat(w) || 0) >= 0.5 &&
          st !== "none" &&
          st !== "hidden" &&
          !isTransparentColor(col),
      );
    };
    const maxBorderRadius = (cs: CSSStyleDeclaration): number =>
      Math.max(
        Number.parseFloat(cs.borderTopLeftRadius) || 0,
        Number.parseFloat(cs.borderTopRightRadius) || 0,
        Number.parseFloat(cs.borderBottomLeftRadius) || 0,
        Number.parseFloat(cs.borderBottomRightRadius) || 0,
      );
    const hasOwnVisualSurface = (el: Element): boolean => {
      const cs = getComputedStyle(el);
      if (cs.backgroundImage && cs.backgroundImage !== "none") return true;
      if (
        !isTransparentColor(cs.backgroundColor) &&
        colorsDiffer(cs.backgroundColor, effectiveBgColor(el.parentElement))
      ) {
        return true;
      }
      if (hasVisibleBorder(cs)) return true;
      if (cs.boxShadow && cs.boxShadow !== "none") return true;
      return false;
    };
    const shortTagSel = (el: Element): string => {
      const tag = el.tagName.toLowerCase();
      const cls =
        typeof el.className === "string" && el.className.trim()
          ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
          : "";
      return `<${tag}${cls}>`;
    };
    const normText = (el: Element): string =>
      (el instanceof HTMLElement ? el.innerText : (el.textContent ?? ""))
        .replace(/\s+/g, " ")
        .trim();
    const visibleMediaCount = (el: Element): number => {
      let count = 0;
      for (const m of el.querySelectorAll("img, svg, canvas, video")) {
        if (visible(m)) count += 1;
      }
      return count;
    };

    // Collect CSS :hover selectors with visual affordance properties on the final compound selector
    const hoverAffordanceProps = [
      "background",
      "background-color",
      "background-image",
      "border",
      "border-color",
      "border-top-color",
      "border-right-color",
      "border-bottom-color",
      "border-left-color",
      "box-shadow",
      "opacity",
      "outline",
      "outline-color",
      "transform",
      "filter",
      "cursor",
    ];
    const splitSelectorList = (selectorText: string): string[] => {
      const out: string[] = [];
      let depthParen = 0;
      let depthBracket = 0;
      let start = 0;
      for (let i = 0; i < selectorText.length; i += 1) {
        const ch = selectorText[i];
        if (ch === "(") depthParen += 1;
        else if (ch === ")" && depthParen > 0) depthParen -= 1;
        else if (ch === "[") depthBracket += 1;
        else if (ch === "]" && depthBracket > 0) depthBracket -= 1;
        else if (ch === "," && depthParen === 0 && depthBracket === 0) {
          out.push(selectorText.slice(start, i).trim());
          start = i + 1;
        }
      }
      const tail = selectorText.slice(start).trim();
      if (tail) out.push(tail);
      return out;
    };
    const extractFinalHoverBase = (selector: string): string | null => {
      if (!selector.includes(":hover")) return null;
      let depthParen = 0;
      let depthBracket = 0;
      let lastCombIdx = -1;
      for (let i = 0; i < selector.length; i += 1) {
        const ch = selector[i];
        if (ch === "(") depthParen += 1;
        else if (ch === ")" && depthParen > 0) depthParen -= 1;
        else if (ch === "[") depthBracket += 1;
        else if (ch === "]" && depthBracket > 0) depthBracket -= 1;
        else if (
          depthParen === 0 &&
          depthBracket === 0 &&
          (ch === " " || ch === ">" || ch === "+" || ch === "~")
        ) {
          lastCombIdx = i;
        }
      }
      const prefix = selector.slice(0, lastCombIdx + 1);
      const lastCompound = selector.slice(lastCombIdx + 1).trim();
      if (!/:hover(?![a-zA-Z0-9_-])/.test(lastCompound)) return null;
      if (/::/.test(lastCompound)) return null;
      const cleanedLast = lastCompound
        .replace(/:hover(?![a-zA-Z0-9_-])/g, "")
        .replace(/:(?:focus|focus-visible|focus-within|active)(?![a-zA-Z0-9_-])/g, "")
        .trim();
      if (!cleanedLast || cleanedLast === "*") return null;
      const base = `${prefix}${cleanedLast}`.trim();
      if (!base || /^(?:html|body|tr|\*)$/i.test(base)) return null;
      return base;
    };
    const hoverBaseSelectorSet = new Set<string>();
    const collectHoverRules = (rules: CSSRuleList): void => {
      for (const rule of Array.from(rules)) {
        if (rule.type === CSSRule.STYLE_RULE) {
          const styleRule = rule as CSSStyleRule;
          if (!styleRule.selectorText.includes(":hover")) continue;
          const hasAffordance = hoverAffordanceProps.some(
            (prop) => styleRule.style.getPropertyValue(prop).trim() !== "",
          );
          if (!hasAffordance) continue;
          for (const sel of splitSelectorList(styleRule.selectorText)) {
            const base = extractFinalHoverBase(sel);
            if (base) hoverBaseSelectorSet.add(base);
          }
        } else if (rule.type === CSSRule.MEDIA_RULE) {
          const mediaRule = rule as CSSMediaRule;
          const cond = mediaRule.conditionText || mediaRule.media.mediaText;
          if (!cond || window.matchMedia(cond).matches) {
            collectHoverRules(mediaRule.cssRules);
          }
        } else if (rule.type === CSSRule.SUPPORTS_RULE) {
          const supportsRule = rule as CSSSupportsRule;
          if (
            typeof CSS === "undefined" ||
            !supportsRule.conditionText ||
            CSS.supports(supportsRule.conditionText)
          ) {
            collectHoverRules(supportsRule.cssRules);
          }
        } else if ("cssRules" in rule && rule.cssRules) {
          collectHoverRules(rule.cssRules as CSSRuleList);
        }
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        if (sheet.cssRules) collectHoverRules(sheet.cssRules);
      } catch {
        // Cross-origin stylesheet cannot be read
      }
    }
    const hoverBaseSelectors = [...hoverBaseSelectorSet];
    const hasOwnCursorPointer = (el: Element): boolean =>
      getComputedStyle(el).cursor === "pointer" &&
      (!el.parentElement || getComputedStyle(el.parentElement).cursor !== "pointer");
    const matchesHoverAffordance = (el: Element): boolean => {
      if (hasOwnCursorPointer(el)) return true;
      for (const sel of hoverBaseSelectors) {
        try {
          if (el.matches(sel)) return true;
        } catch {
          // Ignore invalid selector
        }
      }
      return false;
    };

    const containerTags = new Set(["TD", "TH", "DIV", "LI", "SPAN", "LABEL"]);
    const interactiveDescSel =
      'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [tabindex]:not([tabindex="-1"])';
    const tableIds = new WeakMap<Element, number>();
    let nextTableId = 1;
    const getTableId = (tbl: Element): number => {
      let id = tableIds.get(tbl);
      if (id === undefined) {
        id = nextTableId;
        nextTableId += 1;
        tableIds.set(tbl, id);
      }
      return id;
    };

    interface HitMismatchGroup {
      count: number;
      sampleMessage: string;
    }
    const mismatchGroups = new Map<string, HitMismatchGroup>();
    const recordMismatch = (groupKey: string, sampleMessage: string): void => {
      const existing = mismatchGroups.get(groupKey);
      if (existing) {
        existing.count += 1;
      } else {
        mismatchGroups.set(groupKey, { count: 1, sampleMessage });
      }
    };

    for (const el of document.querySelectorAll('a[href], button, [role="button"], [role="link"]')) {
      if (!visible(el)) continue;
      if (el.closest('[data-allow-hit-target-mismatch="true"]')) continue;
      if (
        (el instanceof HTMLButtonElement && el.disabled) ||
        el.getAttribute("aria-disabled") === "true"
      ) {
        continue;
      }
      const elRect = el.getBoundingClientRect();
      if (elRect.width < 2 || elRect.height < 2) continue;
      const elCs = getComputedStyle(el);

      // Mode A: Inline interactive smaller than a styled/visual non-positioned descendant box
      let matchedModeA = false;
      if (elCs.display === "inline") {
        let worstChild: { child: Element; rect: DOMRect; diff: number } | null = null;
        for (const child of el.querySelectorAll("*")) {
          if (!visible(child)) continue;
          const childCs = getComputedStyle(child);
          if (childCs.position !== "static" && childCs.position !== "relative") continue;
          const isImgOrSvg = child.tagName === "IMG" || child.tagName.toLowerCase() === "svg";
          const isVisualBox = childCs.display !== "inline" || isImgOrSvg;
          if (!isVisualBox) continue;
          const childRect = child.getBoundingClientRect();
          const diffW = childRect.width - elRect.width;
          const diffH = childRect.height - elRect.height;
          if (diffW > 5 || diffH > 5) {
            const diff = Math.max(diffW, diffH);
            if (!worstChild || diff > worstChild.diff) {
              worstChild = { child, rect: childRect, diff };
            }
          }
        }
        if (worstChild) {
          matchedModeA = true;
          const groupKey = `modeA|${shortTagSel(el)}|${shortTagSel(worstChild.child)}`;
          recordMismatch(
            groupKey,
            `hit target ${shortTagSel(el)} ${labelFor(el)} (${Math.round(elRect.width)}x${Math.round(elRect.height)}px, display: inline) is smaller than styled child ${shortTagSel(worstChild.child)} (${Math.round(worstChild.rect.width)}x${Math.round(worstChild.rect.height)}px)`,
          );
        }
      }
      if (matchedModeA) continue;

      // Mode B: Interactive smaller than enclosing visual container
      const elText = normText(el);
      const elMediaCount = visibleMediaCount(el);
      const href = (el.getAttribute("href") ?? "").trim().toLowerCase();
      const isMailtoOrTel = href.startsWith("mailto:") || href.startsWith("tel:");
      const isUnderlined = elCs.textDecorationLine.includes("underline");
      let elHasSurfaceCached: boolean | null = null;
      const getElOrChildHasSurface = (): boolean => {
        if (elHasSurfaceCached !== null) return elHasSurfaceCached;
        elHasSurfaceCached =
          hasOwnVisualSurface(el) ||
          [...el.querySelectorAll("*")].some((d) => visible(d) && hasOwnVisualSurface(d));
        return elHasSurfaceCached;
      };

      let cur: Element | null = el.parentElement;
      for (let step = 0; step < 2 && cur; step += 1) {
        if (cur.closest('[data-allow-hit-target-mismatch="true"]')) break;
        if (!visible(cur)) break;
        const pTag = cur.tagName;
        const canCheckContainer = containerTags.has(pTag);

        if (canCheckContainer) {
          const pRole = cur.getAttribute("role");
          const pInteractiveSelf =
            pRole === "button" ||
            pRole === "link" ||
            pRole === "tab" ||
            (cur.hasAttribute("tabindex") && cur.getAttribute("tabindex") !== "-1");
          if (!pInteractiveSelf) {
            const hasOtherInteractive = [...cur.querySelectorAll(interactiveDescSel)].some(
              (d) => d !== el && !el.contains(d) && visible(d),
            );
            if (hasOtherInteractive) break;

            if (normText(cur) !== elText || visibleMediaCount(cur) !== elMediaCount) {
              break;
            }

            const pRect = cur.getBoundingClientRect();
            const pCs = getComputedStyle(cur);
            const pInnerW = Math.max(
              0,
              pRect.width -
                (Number.parseFloat(pCs.borderLeftWidth) || 0) -
                (Number.parseFloat(pCs.borderRightWidth) || 0),
            );
            const pInnerH = Math.max(
              0,
              pRect.height -
                (Number.parseFloat(pCs.borderTopWidth) || 0) -
                (Number.parseFloat(pCs.borderBottomWidth) || 0),
            );
            const gapW = pInnerW - elRect.width;
            const gapH = pInnerH - elRect.height;
            const pArea = pInnerW * pInnerH;
            const eArea = elRect.width * elRect.height;
            const coverage = pArea > 0 ? Math.min(1, eArea / pArea) : 1;

            const sizeMismatch =
              (gapW > 6 || gapH > 6) && (coverage < 0.85 || gapW >= 12 || gapH >= 12);

            if (sizeMismatch) {
              const signalA = matchesHoverAffordance(cur);
              let signalB = false;
              if (!signalA && !isMailtoOrTel && !isUnderlined && !getElOrChildHasSurface()) {
                if (pTag === "TD" || pTag === "TH") {
                  if (hasOwnBg(pCs)) {
                    const tr = cur.closest("tr");
                    const siblings = tr
                      ? [...tr.children].filter(
                          (c) =>
                            (c.tagName === "TD" || c.tagName === "TH") && c !== cur && visible(c),
                        )
                      : [];
                    if (siblings.length > 0) {
                      signalB =
                        (Boolean(pCs.backgroundImage) && pCs.backgroundImage !== "none") ||
                        siblings.some((sib) =>
                          colorsDiffer(pCs.backgroundColor, effectiveBgColor(sib)),
                        );
                    } else if (pInnerW <= 640 && pInnerH <= 360) {
                      const tbl = cur.closest("table");
                      const refEl = tbl?.parentElement ?? cur.parentElement;
                      signalB =
                        (Boolean(pCs.backgroundImage) && pCs.backgroundImage !== "none") ||
                        colorsDiffer(pCs.backgroundColor, effectiveBgColor(refEl));
                    }
                  }
                } else if (pInnerW >= 16 && pInnerH >= 16 && pInnerW <= 640 && pInnerH <= 360) {
                  const distinctBg =
                    hasOwnBg(pCs) &&
                    ((Boolean(pCs.backgroundImage) && pCs.backgroundImage !== "none") ||
                      colorsDiffer(pCs.backgroundColor, effectiveBgColor(cur.parentElement)));
                  const roundedBorder = hasVisibleBorder(pCs) && maxBorderRadius(pCs) > 0;
                  signalB = distinctBg || roundedBorder;
                }
              }

              if (signalA || signalB) {
                const pct = Math.round(coverage * 100);
                const signalTag = signalA ? "hover/pointer container" : "styled visual container";
                const hasContainerClass =
                  typeof cur.className === "string" && cur.className.trim().length > 0;
                let groupKey: string;
                if ((pTag === "TD" || pTag === "TH") && !hasContainerClass) {
                  const tbl = cur.closest("table");
                  const tr = cur.closest("tr");
                  const colIdx = tr ? [...tr.children].indexOf(cur) : -1;
                  groupKey = `modeB|${tbl ? `t${getTableId(tbl)}` : "td"}|c${colIdx}|${shortTagSel(cur)}|${shortTagSel(el)}`;
                } else {
                  groupKey = `modeB|${shortTagSel(cur)}|${shortTagSel(el)}`;
                }
                recordMismatch(
                  groupKey,
                  `hit target ${shortTagSel(el)} ${labelFor(el)} (${Math.round(elRect.width)}x${Math.round(elRect.height)}px) is smaller than ${signalTag} ${shortTagSel(cur)} (${Math.round(pInnerW)}x${Math.round(pInnerH)}px, ${pct}% area)`,
                );
                break;
              }
            }
          }
        }

        // Only walk past an unstyled transparent wrapper
        if (hasOwnVisualSurface(cur) || matchesHoverAffordance(cur)) {
          break;
        }
        cur = cur.parentElement;
      }
    }

    for (const group of mismatchGroups.values()) {
      const suffix = group.count > 1 ? ` (${group.count} instances)` : "";
      faults.push(["layout/hit-target-matches-visual", `${group.sampleMessage}${suffix}`]);
    }

    // 4d-vi. Flat bottom-underlined tabs must not inherit curved bottom border-radius
    for (const tab of document.querySelectorAll('[role="tab"]')) {
      if (!visible(tab)) continue;
      if (tab.closest('[data-allow-curved-tab-underline="true"]')) continue;
      const cs = getComputedStyle(tab);
      const bBottom = Number.parseFloat(cs.borderBottomWidth) || 0;
      const bTop = Number.parseFloat(cs.borderTopWidth) || 0;
      const bLeft = Number.parseFloat(cs.borderLeftWidth) || 0;
      const bRight = Number.parseFloat(cs.borderRightWidth) || 0;
      const rBL = Number.parseFloat(cs.borderBottomLeftRadius) || 0;
      const rBR = Number.parseFloat(cs.borderBottomRightRadius) || 0;
      if (
        bBottom >= 2 &&
        cs.borderBottomStyle !== "none" &&
        cs.borderBottomStyle !== "hidden" &&
        !isTransparentColor(cs.borderBottomColor) &&
        bTop <= 0.5 &&
        bLeft <= 0.5 &&
        bRight <= 0.5 &&
        (rBL > 1 || rBR > 1)
      ) {
        faults.push([
          "layout/no-curved-tab-underline",
          `tab ${labelFor(tab)} draws a ${Math.round(bBottom)}px bottom-only underline with curved bottom radius (${Math.round(Math.max(rBL, rBR))}px); set border-radius: 0 on flat bottom-underlined tabs`,
        ]);
      }
    }

    // 4d-vii. Single-line control icon/label wrapping & bordered dropdown trailing chevron alignment
    const collectLayoutChildren = (parent: Element): Element[] => {
      const out: Element[] = [];
      for (const ch of Array.from(parent.children)) {
        if (!visible(ch)) continue;
        if (getComputedStyle(ch).display === "contents") {
          out.push(...collectLayoutChildren(ch));
        } else {
          out.push(ch);
        }
      }
      return out;
    };
    const isVisuallyHiddenEl = (el: Element): boolean => {
      const cs = getComputedStyle(el);
      if (cs.position === "absolute" || cs.position === "fixed") {
        const r = el.getBoundingClientRect();
        if (r.width <= 2 && r.height <= 2) return true;
        if (cs.clip === "rect(0px, 0px, 0px, 0px)" || cs.clipPath === "inset(50%)") return true;
      }
      return false;
    };
    for (const ctrl of document.querySelectorAll(
      'button, a[role="button"], [role="combobox"], [role="tab"]',
    )) {
      if (!visible(ctrl)) continue;
      if (ctrl.closest('[data-allow-control-icon-wrap="true"]')) continue;
      const ctrlRect = ctrl.getBoundingClientRect();
      if (ctrlRect.width < 24 || ctrlRect.height < 16) continue;
      const ctrlCs = getComputedStyle(ctrl);
      const isFlex = ctrlCs.display === "flex" || ctrlCs.display === "inline-flex";
      const isGrid = ctrlCs.display === "grid" || ctrlCs.display === "inline-grid";
      if (
        isFlex &&
        (ctrlCs.flexDirection === "column" || ctrlCs.flexDirection === "column-reverse")
      ) {
        continue;
      }
      if (isGrid && ctrlCs.gridTemplateRows.trim().split(/\s+/).filter(Boolean).length >= 2) {
        continue;
      }

      const layoutChildren = collectLayoutChildren(ctrl);
      const directIcons: { el: Element; rect: DOMRect }[] = [];
      for (const ch of layoutChildren) {
        if (ch.tagName.toLowerCase() !== "svg") continue;
        const chCs = getComputedStyle(ch);
        if (chCs.position === "absolute" || chCs.position === "fixed") continue;
        const r = ch.getBoundingClientRect();
        if (r.width >= 6 && r.width <= 32 && r.height >= 6 && r.height <= 32) {
          directIcons.push({ el: ch, rect: r });
        }
      }
      if (directIcons.length === 0) continue;

      const textNodes: { node: Text; rect: DOMRect }[] = [];
      const walker = document.createTreeWalker(ctrl, NodeFilter.SHOW_TEXT);
      let current = walker.nextNode();
      while (current) {
        const txt = current as Text;
        if ((txt.nodeValue ?? "").trim().length > 0) {
          const parentEl = txt.parentElement;
          if (
            parentEl &&
            !parentEl.closest("svg, script, style") &&
            visible(parentEl) &&
            !isVisuallyHiddenEl(parentEl)
          ) {
            const pCs = getComputedStyle(parentEl);
            if (pCs.position !== "absolute" && pCs.position !== "fixed") {
              const range = document.createRange();
              range.selectNodeContents(txt);
              const r = range.getBoundingClientRect();
              if (r.width > 1 && r.height > 1) {
                textNodes.push({ node: txt, rect: r });
              }
            }
          }
        }
        current = walker.nextNode();
      }
      if (textNodes.length === 0) continue;

      const textTop = Math.min(...textNodes.map((t) => t.rect.top));
      const textBottom = Math.max(...textNodes.map((t) => t.rect.bottom));
      let reportedControl = false;
      for (const icon of directIcons) {
        if (icon.rect.top >= textBottom - 2 || textTop >= icon.rect.bottom - 2) {
          const where = icon.rect.top >= textBottom - 2 ? "below" : "above";
          faults.push([
            "layout/no-control-icon-wrap",
            `control ${labelFor(ctrl)} ${shortTagSel(ctrl)} stacks its <svg> icon ${where} its label (display: ${ctrlCs.display}; svg y=${Math.round(icon.rect.top)}..${Math.round(icon.rect.bottom)} vs text y=${Math.round(textTop)}..${Math.round(textBottom)}); use display: inline-flex; align-items: center so the icon stays on the same row`,
          ]);
          reportedControl = true;
          break;
        }
      }
      if (reportedControl) continue;

      // Bordered dropdown / combobox triggers should pin trailing chevrons to the far right
      const isDropdownTrigger =
        ctrl.hasAttribute("aria-haspopup") || ctrl.getAttribute("role") === "combobox";
      if (!isDropdownTrigger || ctrlRect.width < 160 || ctrlRect.height > 56) continue;
      const bTop = Number.parseFloat(ctrlCs.borderTopWidth) || 0;
      const bBottom = Number.parseFloat(ctrlCs.borderBottomWidth) || 0;
      const bLeft = Number.parseFloat(ctrlCs.borderLeftWidth) || 0;
      const bRight = Number.parseFloat(ctrlCs.borderRightWidth) || 0;
      const hasFullBorder =
        bTop >= 0.5 &&
        bBottom >= 0.5 &&
        bLeft >= 0.5 &&
        bRight >= 0.5 &&
        !isTransparentColor(ctrlCs.borderTopColor) &&
        !isTransparentColor(ctrlCs.borderBottomColor) &&
        !isTransparentColor(ctrlCs.borderLeftColor) &&
        !isTransparentColor(ctrlCs.borderRightColor);
      if (!hasFullBorder) continue;
      if (ctrlCs.justifyContent === "center" || ctrlCs.textAlign === "center") continue;

      const lastIcon = directIcons[directIcons.length - 1];
      if (!lastIcon) continue;
      const followsAllText = textNodes.every((t) =>
        Boolean(t.node.compareDocumentPosition(lastIcon.el) & Node.DOCUMENT_POSITION_FOLLOWING),
      );
      if (!followsAllText) continue;
      const padRight = Number.parseFloat(ctrlCs.paddingRight) || 0;
      const trailingGap = ctrlRect.right - lastIcon.rect.right;
      const maxAllowedGap = Math.max(24, padRight + bRight + 14);
      if (
        trailingGap > maxAllowedGap &&
        lastIcon.rect.right < ctrlRect.left + ctrlRect.width * 0.85
      ) {
        faults.push([
          "layout/no-control-icon-wrap",
          `dropdown trigger ${labelFor(ctrl)} ${shortTagSel(ctrl)} leaves its trailing <svg> chevron ${Math.round(trailingGap)}px from the right edge (trigger width ${Math.round(ctrlRect.width)}px); give the label flex: 1 or justify-content: space-between so the chevron aligns to the far right`,
        ]);
      }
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
      const hasTopHeader = [...document.querySelectorAll('header, nav, [role="navigation"]')].some(
        (h) => {
          if (h === nav || !visible(h)) return false;
          const hr = h.getBoundingClientRect();
          return hr.top <= 16 && hr.bottom <= 120 && hr.width >= window.innerWidth * 0.5;
        },
      );
      if (insideMain && ((r.top > 96 && !isNavElement) || (r.top > 180 && hasTopHeader))) {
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

// Layout geometry for `design audit` state transitions (layout/no-column-bounce).
// Captured before and after a state's actions on the same page, then compared by
// diffLayoutGeometry in ui-rules.ts. Self-contained: runs inside page.evaluate.
export function captureLayoutGeometryInPage(): unknown {
  const toggleSel =
    'input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="switch"], [role="radio"], button[aria-pressed]';
  const controlSel =
    'input:not([type="hidden"]), select, textarea, button, [role="checkbox"], [role="switch"], [role="radio"], [role="combobox"]';
  const visible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none";
  };
  const norm = (s: string | null | undefined): string =>
    (s ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  const controlId = (el: Element): string =>
    `${el.tagName.toLowerCase()}:${norm(el.getAttribute("aria-label") || el.id || el.getAttribute("name") || el.getAttribute("role") || el.getAttribute("type"))}`;
  const controlsOf = (root: Element): Element[] =>
    [...root.querySelectorAll(controlSel)].filter(visible);
  const uniqueKey = (counts: Map<string, number>, base: string): string => {
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    return n > 1 ? `${base}#${n}` : base;
  };

  const tables: unknown[] = [];
  const tableKeys = new Map<string, number>();
  for (const table of document.querySelectorAll("table")) {
    if (!visible(table) || table.closest('[data-allow-column-shift="true"]')) continue;
    const headRow =
      table.tHead?.rows[table.tHead.rows.length - 1] ??
      [...table.rows].find((r) => r.querySelector("th"));
    if (!headRow) continue;
    const tr = table.getBoundingClientRect();
    const columns = [...headRow.cells].map((c) => {
      const r = c.getBoundingClientRect();
      return { label: norm(c.innerText), left: r.left - tr.left, width: r.width };
    });
    const ctxEl = table.parentElement?.closest(
      '[id], [aria-label], [role="dialog"], dialog, section',
    );
    const ctxLabel = ctxEl?.getAttribute("aria-label");
    const context = ctxEl
      ? `${ctxEl.tagName.toLowerCase()}${ctxEl.id ? `#${ctxEl.id}` : ""}${ctxLabel ? `[${norm(ctxLabel)}]` : ""}`
      : "";
    const signature = `${columns.length}:${columns.map((c) => c.label).join("|")}`;
    const rowKeys = new Map<string, number>();
    const rows = [...table.querySelectorAll(":scope > tbody > tr")]
      .filter((r): r is HTMLTableRowElement => r instanceof HTMLTableRowElement && visible(r))
      .map((row) => {
        const rr = row.getBoundingClientRect();
        const base = norm(
          row.id ||
            row.dataset.key ||
            row.dataset.id ||
            [...row.cells].map((c) => norm(c.innerText)).find(Boolean),
        );
        const controls: { col: number; id: string; cx: number; cy: number }[] = [];
        let ci = 0;
        for (const cell of [...row.cells]) {
          const found = controlsOf(cell);
          const ctl = found.length === 1 ? found[0] : undefined;
          if (ctl && cell.colSpan === 1) {
            const r = ctl.getBoundingClientRect();
            controls.push({
              col: ci,
              id: controlId(ctl),
              cx: r.left + r.width / 2 - tr.left,
              cy: r.top + r.height / 2 - rr.top,
            });
          }
          ci += cell.colSpan;
        }
        return {
          key: uniqueKey(rowKeys, base || "row"),
          height: rr.height,
          controlSig: controlsOf(row).map(controlId).join(","),
          controls,
        };
      });
    tables.push({
      key: uniqueKey(tableKeys, `${context}::${signature}`),
      label: columns
        .map((c) => c.label)
        .filter(Boolean)
        .slice(0, 4)
        .join(" | "),
      tableLayout: getComputedStyle(table).tableLayout,
      width: tr.width,
      columns,
      rows,
    });
  }

  // Identifiable control rows and cards outside tables (e.g. checklist rows, settings cards).
  const groups: unknown[] = [];
  const groupKeys = new Map<string, number>();
  for (const el of document.querySelectorAll("[id], [data-testid], [data-item], [data-key]")) {
    if (el.closest("table") || el.closest('[data-allow-column-shift="true"]')) continue;
    if (el.matches(controlSel) || !visible(el)) continue;
    const controls = controlsOf(el);
    const r = el.getBoundingClientRect();
    if (r.height > 320) continue;
    const attr =
      (el.id && `#${el.id}`) ||
      (el.getAttribute("data-testid") && `[data-testid=${el.getAttribute("data-testid")}]`) ||
      (el.getAttribute("data-item") && `[data-item=${el.getAttribute("data-item")}]`) ||
      `[data-key=${el.getAttribute("data-key")}]`;
    groups.push({
      key: uniqueKey(groupKeys, `${el.tagName.toLowerCase()}${attr}`),
      width: r.width,
      height: r.height,
      toggles: controls.filter((c) => c.matches(toggleSel)).map(controlId),
      controls: controls.map(controlId),
      expanded: Boolean(el.querySelector('[aria-expanded="true"], details[open]')),
    });
  }

  return { page: `${location.origin}${location.pathname}`, tables, groups };
}
