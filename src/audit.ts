import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright-core";
import { z } from "zod";
import { launchChromium } from "./browser.ts";
import { selectProfile } from "./context.ts";
import { resolveDesignContext, resolveRouteOverrides } from "./plugins.ts";
import { type ResolvedBudget, resolveBudget, VIEWPORT_DIMENSIONS } from "./profiles.ts";
import {
  type AuditAction,
  AuditManifestSchema,
  type Finding,
  type ViewportPreset,
} from "./schemas.ts";
import {
  COLUMN_BOUNCE_RULE,
  collectViewportFindings,
  diffLayoutGeometry,
  LayoutGeometrySchema,
  RawBrowserEvalSchema,
  RULE_FIX_HINTS,
} from "./ui-rules.ts";
import {
  buildBrowserEvalConfig,
  captureLayoutGeometryInPage,
  evaluateDomInPage,
} from "./ui-snapshot.ts";

export const AuditTelemetrySchema = z.object({
  fontFamilies: z.record(z.string(), z.number().int().nonnegative()),
  fontSizesPx: z.record(z.string(), z.number().int().nonnegative()),
  borderRadiiPx: z.record(z.string(), z.number().int().nonnegative()),
  nonNeutralColors: z.record(z.string(), z.number().int().nonnegative()),
  nativeSelectCount: z.number().int().nonnegative(),
  rawButtonCount: z.number().int().nonnegative(),
  headerHeightPx: z.number().nullable(),
  overflowPx: z.number().nonnegative(),
  smallTapTargetCount: z.number().int().nonnegative(),
  sidebarDetected: z.boolean(),
});
export type AuditTelemetry = z.infer<typeof AuditTelemetrySchema>;

export interface AuditRunEntry {
  readonly route: string;
  readonly url: string;
  readonly viewport: ViewportPreset;
  readonly width: number;
  readonly height: number;
  readonly screenshot: string;
  readonly profile?: string;
  readonly ignored_rules?: readonly string[];
  readonly findings: readonly Finding[];
  readonly telemetry: AuditTelemetry;
}

export interface SuggestedRule {
  readonly id: string;
  readonly severity: "error" | "warning" | "info";
  readonly title: string;
  readonly reason: string;
  readonly evidence: readonly string[];
  readonly fix_hint: string;
}

export interface AuditRollup {
  readonly total_routes: number;
  readonly total_runs: number;
  readonly total_findings: number;
  readonly error_count: number;
  readonly warning_count: number;
  readonly distinct_font_families: number;
  readonly font_families: Readonly<Record<string, number>>;
  readonly distinct_font_sizes: number;
  readonly font_sizes_px: Readonly<Record<string, number>>;
  readonly distinct_border_radii: number;
  readonly border_radii_px: Readonly<Record<string, number>>;
  readonly non_neutral_colors: Readonly<Record<string, number>>;
  readonly routes_with_native_select: readonly string[];
  readonly routes_with_overflow: readonly {
    readonly route: string;
    readonly viewport: ViewportPreset;
    readonly overflow_px: number;
  }[];
  readonly routes_with_sidebar: readonly string[];
  readonly findings_by_rule: Readonly<
    Record<
      string,
      {
        readonly count: number;
        readonly routes: readonly string[];
        readonly viewports: readonly string[];
      }
    >
  >;
}

export interface AuditResult {
  readonly manifest: string;
  readonly profile: string;
  readonly strict_public: boolean;
  readonly out_dir: string;
  readonly audit_json: string;
  readonly viewports: readonly ViewportPreset[];
  readonly runs: readonly AuditRunEntry[];
  readonly rollup: AuditRollup;
  readonly suggested_rules: readonly SuggestedRule[];
}

function resolveRouteUrl(rawUrl: string, manifestDir: string): string {
  if (/^(https?|file):\/\//i.test(rawUrl)) {
    return rawUrl;
  }
  const abs = isAbsolute(rawUrl) ? rawUrl : resolve(manifestDir, rawUrl);
  if (!existsSync(abs)) {
    throw new Error(`Audit route target does not exist: ${abs}`);
  }
  return pathToFileURL(abs).href;
}

function sanitizeFileSegment(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "route";
}

function evaluateAuditTelemetryInPage(): unknown {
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

  const inc = (map: Record<string, number>, key: string): void => {
    map[key] = (map[key] ?? 0) + 1;
  };

  const isChromaticRgb = (colorStr: string): string | null => {
    const m = colorStr.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (!m) return null;
    if (m[4] !== undefined && Number.parseFloat(m[4]) < 0.15) return null;
    const r = Number(m[1]);
    const g = Number(m[2]);
    const b = Number(m[3]);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    if (d < 28 || max === 0 || d / max < 0.22) return null;
    const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    return hex;
  };

  const fontFamilies: Record<string, number> = {};
  const fontSizesPx: Record<string, number> = {};
  const borderRadiiPx: Record<string, number> = {};
  const nonNeutralColors: Record<string, number> = {};
  let nativeSelectCount = 0;
  let rawButtonCount = 0;
  let smallTapTargetCount = 0;

  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    const tag = el.tagName;
    const own = ownText(el);

    if (tag === "SELECT") {
      nativeSelectCount += 1;
    } else if (tag === "BUTTON") {
      rawButtonCount += 1;
    }

    if (tag === "BUTTON" || tag === "SELECT" || tag === "A" || tag === "INPUT") {
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.height < 28) {
        smallTapTargetCount += 1;
      }
    }

    if (own.length > 0 && !el.closest("code, pre")) {
      const primaryFamily = (cs.fontFamily.split(",")[0] ?? "")
        .replace(/^["'\s]+|["'\s]+$/g, "")
        .trim();
      if (primaryFamily) {
        inc(fontFamilies, primaryFamily);
      }
      const fs = Number.parseFloat(cs.fontSize);
      if (Number.isFinite(fs) && fs > 0) {
        inc(fontSizesPx, String(Math.round(fs)));
      }
    }

    const radius = Number.parseFloat(cs.borderTopLeftRadius);
    if (Number.isFinite(radius) && radius > 0) {
      inc(borderRadiiPx, String(Math.round(radius)));
    }

    if (tag !== "IMG" && tag !== "VIDEO" && !el.closest("svg")) {
      for (const colorStr of [cs.color, cs.backgroundColor, cs.borderTopColor]) {
        const hex = isChromaticRgb(colorStr);
        if (hex) inc(nonNeutralColors, hex);
      }
    }
  }

  let headerHeightPx: number | null = null;
  for (const h of document.querySelectorAll("header, .topbar, .hero, [data-header]")) {
    if (!visible(h)) continue;
    const r = h.getBoundingClientRect();
    if (r.top < 120) {
      const rounded = Math.round(r.height);
      if (headerHeightPx === null || rounded > headerHeightPx) {
        headerHeightPx = rounded;
      }
    }
  }

  let sidebarDetected = false;
  if (window.innerWidth >= 768) {
    const minSidebarHeight = Math.min(window.innerHeight * 0.5, 420);
    for (const nav of document.querySelectorAll('aside, nav, [role="navigation"]')) {
      if (!visible(nav)) continue;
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
        sidebarDetected = true;
        break;
      }
    }
  }

  const de = document.documentElement;
  const overflowPx = Math.max(0, Math.round(de.scrollWidth - de.clientWidth));

  const topColors = Object.fromEntries(
    Object.entries(nonNeutralColors)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 20),
  );

  return {
    fontFamilies,
    fontSizesPx,
    borderRadiiPx,
    nonNeutralColors: topColors,
    nativeSelectCount,
    rawButtonCount,
    headerHeightPx,
    overflowPx,
    smallTapTargetCount,
    sidebarDetected,
  };
}

function mergeCounts(
  target: Record<string, number>,
  source: Readonly<Record<string, number>>,
): void {
  for (const [k, v] of Object.entries(source)) {
    target[k] = (target[k] ?? 0) + v;
  }
}

function sortRecordDesc(
  rec: Readonly<Record<string, number>>,
  limit?: number,
): Record<string, number> {
  const entries = Object.entries(rec).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return Object.fromEntries(limit ? entries.slice(0, limit) : entries);
}

export function buildAuditRollup(runs: readonly AuditRunEntry[]): AuditRollup {
  const routes = new Set<string>();
  const fontFamilies: Record<string, number> = {};
  const fontSizesPx: Record<string, number> = {};
  const borderRadiiPx: Record<string, number> = {};
  const nonNeutralColors: Record<string, number> = {};
  const routesWithNativeSelect = new Set<string>();
  const routesWithSidebar = new Set<string>();
  const routesWithOverflow: { route: string; viewport: ViewportPreset; overflow_px: number }[] = [];
  const findingsByRuleMap = new Map<
    string,
    { count: number; routes: Set<string>; viewports: Set<string> }
  >();

  let totalFindings = 0;
  let errorCount = 0;
  let warningCount = 0;

  for (const run of runs) {
    routes.add(run.route);
    mergeCounts(fontFamilies, run.telemetry.fontFamilies);
    mergeCounts(fontSizesPx, run.telemetry.fontSizesPx);
    mergeCounts(borderRadiiPx, run.telemetry.borderRadiiPx);
    mergeCounts(nonNeutralColors, run.telemetry.nonNeutralColors);

    if (run.telemetry.nativeSelectCount > 0) {
      routesWithNativeSelect.add(run.route);
    }
    if (run.telemetry.sidebarDetected) {
      routesWithSidebar.add(run.route);
    }
    if (run.telemetry.overflowPx > 1) {
      routesWithOverflow.push({
        route: run.route,
        viewport: run.viewport,
        overflow_px: run.telemetry.overflowPx,
      });
    }

    for (const f of run.findings) {
      totalFindings += 1;
      if (f.severity === "error") errorCount += 1;
      else if (f.severity === "warning") warningCount += 1;
      let entry = findingsByRuleMap.get(f.rule);
      if (!entry) {
        entry = { count: 0, routes: new Set(), viewports: new Set() };
        findingsByRuleMap.set(f.rule, entry);
      }
      entry.count += 1;
      entry.routes.add(run.route);
      entry.viewports.add(run.viewport);
    }
  }

  const findingsByRule: Record<
    string,
    {
      readonly count: number;
      readonly routes: readonly string[];
      readonly viewports: readonly string[];
    }
  > = {};
  for (const [rule, entry] of [...findingsByRuleMap.entries()].sort(
    (a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]),
  )) {
    findingsByRule[rule] = {
      count: entry.count,
      routes: [...entry.routes].sort(),
      viewports: [...entry.viewports].sort(),
    };
  }

  return {
    total_routes: routes.size,
    total_runs: runs.length,
    total_findings: totalFindings,
    error_count: errorCount,
    warning_count: warningCount,
    distinct_font_families: Object.keys(fontFamilies).length,
    font_families: sortRecordDesc(fontFamilies),
    distinct_font_sizes: Object.keys(fontSizesPx).length,
    font_sizes_px: sortRecordDesc(fontSizesPx),
    distinct_border_radii: Object.keys(borderRadiiPx).length,
    border_radii_px: sortRecordDesc(borderRadiiPx),
    non_neutral_colors: sortRecordDesc(nonNeutralColors, 20),
    routes_with_native_select: [...routesWithNativeSelect].sort(),
    routes_with_overflow: routesWithOverflow,
    routes_with_sidebar: [...routesWithSidebar].sort(),
    findings_by_rule: findingsByRule,
  };
}

export function generateSuggestedRules(
  rollup: AuditRollup,
  budget: ResolvedBudget,
): SuggestedRule[] {
  const suggestions: SuggestedRule[] = [];

  if (rollup.routes_with_native_select.length >= 2) {
    suggestions.push({
      id: "components/no-native-select",
      severity: "warning",
      title: "Replace native <select> elements with a styled Select component",
      reason: `Native <select> elements were detected on ${rollup.routes_with_native_select.length} routes.`,
      evidence: rollup.routes_with_native_select.map((r) => `route:${r}`),
      fix_hint:
        "Adopt a shared design-system Select component and ban raw <select> in product views.",
    });
  }

  if (rollup.distinct_font_sizes > 12) {
    const sizes = Object.keys(rollup.font_sizes_px)
      .map(Number)
      .sort((a, b) => a - b)
      .map((n) => `${n}px`);
    suggestions.push({
      id: "typography/scale-sprawl",
      severity: "warning",
      title: "Tighten typography scale to <= 12 distinct font sizes",
      reason: `Detected ${rollup.distinct_font_sizes} distinct font sizes across audited pages.`,
      evidence: sizes.slice(0, 16),
      fix_hint: "Collapse ad-hoc pixel sizes into a documented type scale (6-10 steps).",
    });
  }

  if (rollup.distinct_font_families > 3) {
    const families = Object.entries(rollup.font_families)
      .slice(0, 8)
      .map(([name, count]) => `${name} (${count})`);
    suggestions.push({
      id: "typography/font-family-sprawl",
      severity: "warning",
      title: "Lock product UI to approved font families",
      reason: `Detected ${rollup.distinct_font_families} distinct primary font families across audited pages.`,
      evidence: families,
      fix_hint:
        "Set required_font_families in your taste profile to stop stray fonts from bleeding in.",
    });
  }

  if (rollup.distinct_border_radii > 6) {
    const radii = Object.keys(rollup.border_radii_px)
      .map(Number)
      .sort((a, b) => a - b)
      .map((n) => `${n}px`);
    suggestions.push({
      id: "tokens/border-radius-sprawl",
      severity: "info",
      title: "Consolidate border-radius tokens",
      reason: `Detected ${rollup.distinct_border_radii} distinct non-zero border radii across audited pages.`,
      evidence: radii.slice(0, 12),
      fix_hint: "Standardize surface and control radii to 2-4 shared CSS variables.",
    });
  }

  const intermediateOverflows = rollup.routes_with_overflow.filter(
    (o) => o.viewport === "tablet" || o.viewport === "tablet-landscape" || o.viewport === "laptop",
  );
  if (intermediateOverflows.length > 0 || rollup.routes_with_overflow.length >= 2) {
    const list =
      intermediateOverflows.length > 0 ? intermediateOverflows : rollup.routes_with_overflow;
    suggestions.push({
      id: "layout/responsive-overflow",
      severity: "error",
      title: "Eliminate horizontal overflow at responsive breakpoints",
      reason: `Horizontal overflow detected in ${list.length} route/viewport check(s).`,
      evidence: list.slice(0, 8).map((o) => `${o.route}@${o.viewport} (+${o.overflow_px}px)`),
      fix_hint:
        "Audit fixed widths, wide tables, and non-wrapping flex rows at tablet and laptop widths.",
    });
  }

  const toolbarWrap = rollup.findings_by_rule["layout/no-toolbar-wrap"];
  if (toolbarWrap && toolbarWrap.count >= 2) {
    suggestions.push({
      id: "layout/toolbar-density",
      severity: "warning",
      title: "Move secondary toolbar controls into a popover",
      reason: `Toolbar wrapping occurred ${toolbarWrap.count} times across ${toolbarWrap.routes.length} route(s).`,
      evidence: toolbarWrap.routes.map((r) => `route:${r} (${toolbarWrap.viewports.join(",")})`),
      fix_hint:
        "Keep primary filters on one row and fold secondary controls into an overflow popover.",
    });
  }

  const clippedControls = rollup.findings_by_rule["layout/no-clipped-controls"];
  if (clippedControls && clippedControls.count >= 2) {
    suggestions.push({
      id: "layout/no-clipped-controls",
      severity: "error",
      title: "Stop clipping interactive controls inside narrow containers",
      reason: `Clipped interactive controls were detected ${clippedControls.count} times across ${clippedControls.routes.length} route(s).`,
      evidence: clippedControls.routes.map(
        (r) => `route:${r} (${clippedControls.viewports.join(",")})`,
      ),
      fix_hint:
        "Allow filter bars and cards to wrap, apply min-width: 0, or enable overflow-x: auto instead of overflow-x: hidden/clip.",
    });
  }

  const hitTargetMismatch = rollup.findings_by_rule["layout/hit-target-matches-visual"];
  if (hitTargetMismatch && hitTargetMismatch.count >= 1) {
    suggestions.push({
      id: "layout/hit-target-matches-visual",
      severity: "error",
      title: "Match interactive hit targets to their visual button or cell shape",
      reason: `Hit-target vs visual shape mismatches were detected ${hitTargetMismatch.count} time(s) across ${hitTargetMismatch.routes.length} route(s).`,
      evidence: hitTargetMismatch.routes.map(
        (r) => `route:${r} (${hitTargetMismatch.viewports.join(",")})`,
      ),
      fix_hint:
        "Move visual padding onto the interactive <a>/<button> and use display: block or full width/height so the entire visual shape is clickable.",
    });
  }

  const curvedTabUnderline = rollup.findings_by_rule["layout/no-curved-tab-underline"];
  if (curvedTabUnderline && curvedTabUnderline.count >= 1) {
    suggestions.push({
      id: "layout/no-curved-tab-underline",
      severity: "error",
      title: "Remove corner rounding on flat bottom-underlined tabs",
      reason: `Curved bottom-underlined tabs were detected ${curvedTabUnderline.count} time(s) across ${curvedTabUnderline.routes.length} route(s).`,
      evidence: curvedTabUnderline.routes.map(
        (r) => `route:${r} (${curvedTabUnderline.viewports.join(",")})`,
      ),
      fix_hint:
        'Set border-radius: 0 on flat bottom-underlined [role="tab"] elements so inherited button rounding does not curve the underline corners upward.',
    });
  }

  const controlIconWrap = rollup.findings_by_rule["layout/no-control-icon-wrap"];
  if (controlIconWrap && controlIconWrap.count >= 1) {
    suggestions.push({
      id: "layout/no-control-icon-wrap",
      severity: "error",
      title: "Keep control icons on the same row and dropdown chevrons at the far right",
      reason: `Stacked control icons or misaligned dropdown chevrons were detected ${controlIconWrap.count} time(s) across ${controlIconWrap.routes.length} route(s).`,
      evidence: controlIconWrap.routes.map(
        (r) => `route:${r} (${controlIconWrap.viewports.join(",")})`,
      ),
      fix_hint:
        "Add display: inline-flex; align-items: center on interactive controls with icons, and give dropdown trigger labels flex: 1 so trailing chevrons sit at the far right.",
    });
  }

  const contrast = rollup.findings_by_rule["wcag/text-contrast"];
  if (contrast && contrast.count >= 2) {
    suggestions.push({
      id: "wcag/contrast-token-audit",
      severity: "error",
      title: "Audit muted foreground and surface contrast tokens",
      reason: `WCAG text contrast failed ${contrast.count} times across ${contrast.routes.length} route(s).`,
      evidence: contrast.routes.map((r) => `route:${r}`),
      fix_hint:
        "Darken muted ink tokens or lighten surfaces so body text meets 4.5:1 contrast everywhere.",
    });
  }

  const eyebrow = rollup.findings_by_rule.eyebrow;
  if (eyebrow && eyebrow.count >= 2) {
    suggestions.push({
      id: "copy/ban-eyebrows",
      severity: "warning",
      title: "Remove uppercase tracked eyebrow labels across views",
      reason: `Eyebrow micro-kickers were flagged ${eyebrow.count} times across ${eyebrow.routes.length} route(s).`,
      evidence: eyebrow.routes.map((r) => `route:${r}`),
      fix_hint: "Delete uppercase letter-spaced eyebrows and let heading scale carry hierarchy.",
    });
  }

  if (rollup.routes_with_sidebar.length >= 2 && !budget.flags.has("no-left-sidebar")) {
    suggestions.push({
      id: "layout/consider-no-left-sidebar",
      severity: "info",
      title: "Left-rail navigation sidebar detected across multiple routes",
      reason: `A vertical left-rail sidebar was detected on ${rollup.routes_with_sidebar.length} routes.`,
      evidence: rollup.routes_with_sidebar.map((r) => `route:${r}`),
      fix_hint:
        "Enable no_left_sidebar = true in your taste profile if your product standardizes on top navigation.",
    });
  }

  return suggestions;
}

const ACTION_TIMEOUT_MS = 2500;

function formatActionError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split("\n", 1)[0] ?? raw;
  return firstLine.slice(0, 180);
}

function describeClickAction(action: Extract<AuditAction, { kind: "click" }>): string {
  if (action.selector) return `selector="${action.selector}"`;
  if (action.role) {
    return action.name ? `role="${action.role}" name="${action.name}"` : `role="${action.role}"`;
  }
  return `text="${action.text ?? ""}"`;
}

async function executeAuditActions(options: {
  readonly page: Page;
  readonly actions: readonly AuditAction[];
  readonly fileLabel: string;
  readonly viewportTag: string;
}): Promise<Finding[]> {
  const { page, actions, fileLabel, viewportTag } = options;
  const actionFindings: Finding[] = [];

  for (const action of actions) {
    switch (action.kind) {
      case "click": {
        try {
          const base = action.selector
            ? page.locator(action.selector)
            : action.role
              ? page.getByRole(
                  action.role as Parameters<Page["getByRole"]>[0],
                  action.name ? { name: action.name } : undefined,
                )
              : page.getByText(action.text ?? "");
          const target = action.nth !== undefined ? base.nth(action.nth) : base.first();
          await target.waitFor({ state: "visible", timeout: ACTION_TIMEOUT_MS });
          await target.click({ timeout: ACTION_TIMEOUT_MS });
        } catch (err) {
          if (!action.optional) {
            actionFindings.push({
              severity: "error",
              rule: "audit/action-failed",
              file: fileLabel,
              line: 0,
              message: `${viewportTag}click action failed (${describeClickAction(action)}): ${formatActionError(err)}`,
            });
          }
        }
        break;
      }
      case "fill": {
        try {
          const target = page.locator(action.selector).first();
          await target.waitFor({ state: "visible", timeout: ACTION_TIMEOUT_MS });
          await target.fill(action.value, { timeout: ACTION_TIMEOUT_MS });
        } catch (err) {
          if (!action.optional) {
            actionFindings.push({
              severity: "error",
              rule: "audit/action-failed",
              file: fileLabel,
              line: 0,
              message: `${viewportTag}fill action failed (selector="${action.selector}"): ${formatActionError(err)}`,
            });
          }
        }
        break;
      }
      case "press": {
        try {
          await page.keyboard.press(action.key);
        } catch (err) {
          actionFindings.push({
            severity: "error",
            rule: "audit/action-failed",
            file: fileLabel,
            line: 0,
            message: `${viewportTag}press action failed (key="${action.key}"): ${formatActionError(err)}`,
          });
        }
        break;
      }
      case "wait": {
        await page.waitForTimeout(action.ms);
        break;
      }
      case "wait_selector": {
        try {
          await page.waitForSelector(action.selector, {
            timeout: action.timeout_ms ?? 5000,
          });
        } catch (err) {
          if (!action.optional) {
            actionFindings.push({
              severity: "error",
              rule: "audit/action-failed",
              file: fileLabel,
              line: 0,
              message: `${viewportTag}wait_selector action failed (selector="${action.selector}"): ${formatActionError(err)}`,
            });
          }
        }
        break;
      }
      case "theme": {
        await page.emulateMedia({ colorScheme: action.mode });
        await page.evaluate((mode) => {
          document.documentElement.classList.toggle("dark", mode === "dark");
          document.documentElement.setAttribute("data-theme", mode);
        }, action.mode);
        break;
      }
      case "evaluate": {
        try {
          await page.evaluate(action.script);
        } catch (err) {
          actionFindings.push({
            severity: "error",
            rule: "audit/action-failed",
            file: fileLabel,
            line: 0,
            message: `${viewportTag}evaluate action failed: ${formatActionError(err)}`,
          });
        }
        break;
      }
      default: {
        const _exhaustive: never = action;
        return _exhaustive;
      }
    }
  }

  return actionFindings;
}

interface AuditTask {
  readonly routeName: string;
  readonly targetUrl: string;
  readonly viewport: ViewportPreset;
  readonly screenshotPath: string;
  readonly preWaitSelector?: string;
  readonly postWaitSelector?: string;
  readonly waitMs: number;
  readonly actions: readonly AuditAction[];
  /** State actions run after `actions`; layout geometry is compared across them. */
  readonly stateActions: readonly AuditAction[];
  readonly profileOverride?: string;
  readonly ignoreRules: readonly string[];
}

export async function runAudit(options: {
  readonly manifestPath: string;
  readonly cwd: string;
  readonly outDir?: string;
  readonly viewports?: readonly ViewportPreset[];
  readonly storageState?: string;
  readonly profile?: string;
  readonly concurrency?: number;
  readonly strictPublic: boolean;
}): Promise<AuditResult> {
  const absManifest = resolve(options.cwd, options.manifestPath);
  if (!existsSync(absManifest)) {
    throw new Error(`Audit manifest does not exist: ${absManifest}`);
  }

  const rawToml = Bun.TOML.parse(readFileSync(absManifest, "utf8"));
  const parsed = AuditManifestSchema.safeParse(rawToml);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid audit manifest ${absManifest}: ${issues}`);
  }
  const manifest = parsed.data;
  const manifestDir = dirname(absManifest);

  const outDir = options.outDir
    ? resolve(options.cwd, options.outDir)
    : isAbsolute(manifest.out_dir)
      ? manifest.out_dir
      : resolve(manifestDir, manifest.out_dir);
  const screensDir = join(outDir, "screens");
  mkdirSync(screensDir, { recursive: true });

  const storageStatePath = options.storageState
    ? resolve(options.cwd, options.storageState)
    : manifest.storage_state
      ? isAbsolute(manifest.storage_state)
        ? manifest.storage_state
        : resolve(manifestDir, manifest.storage_state)
      : undefined;

  let initScriptContent: string | undefined;
  if (manifest.init_script) {
    const initPath = isAbsolute(manifest.init_script)
      ? manifest.init_script
      : resolve(manifestDir, manifest.init_script);
    if (!existsSync(initPath)) {
      throw new Error(`Audit init_script does not exist: ${initPath}`);
    }
    initScriptContent = readFileSync(initPath, "utf8");
  }

  const ctx = resolveDesignContext({
    repoRoot: options.cwd,
    strictPublic: options.strictPublic,
  });
  const selected = selectProfile(ctx, options.profile ?? manifest.profile, "ui");
  const budget = resolveBudget(selected.profile);
  const viewports: readonly ViewportPreset[] =
    options.viewports && options.viewports.length > 0 ? options.viewports : manifest.viewports;

  const resolveTaskViewports = (
    overrideVps: readonly ViewportPreset[] | undefined,
  ): readonly ViewportPreset[] => {
    if (overrideVps && overrideVps.length > 0) {
      if (options.viewports && options.viewports.length > 0) {
        return overrideVps.filter((vp) => options.viewports?.includes(vp));
      }
      return overrideVps;
    }
    return viewports;
  };

  const tasks: AuditTask[] = [];
  for (const route of manifest.routes) {
    const targetUrl = resolveRouteUrl(route.url, manifestDir);
    const safeRoute = sanitizeFileSegment(route.name);
    const routeActions = route.actions ?? [];
    const routeIgnoreRules = route.ignore_rules ?? [];

    if (!route.states || route.states.length === 0) {
      for (const vp of resolveTaskViewports(route.viewports)) {
        tasks.push({
          routeName: route.name,
          targetUrl,
          viewport: vp,
          screenshotPath: join(screensDir, `${safeRoute}-${vp}.png`),
          preWaitSelector: route.wait_selector,
          waitMs: route.wait_ms ?? manifest.wait_ms,
          actions: routeActions,
          stateActions: [],
          profileOverride: route.profile,
          ignoreRules: routeIgnoreRules,
        });
      }
    } else {
      const hasDefaultState = route.states.some((s) => s.name === "default");
      const captureDefault = route.capture_default !== false && !hasDefaultState;
      if (captureDefault) {
        for (const vp of resolveTaskViewports(route.viewports)) {
          tasks.push({
            routeName: route.name,
            targetUrl,
            viewport: vp,
            screenshotPath: join(screensDir, `${safeRoute}-${vp}.png`),
            preWaitSelector: route.wait_selector,
            waitMs: route.wait_ms ?? manifest.wait_ms,
            actions: routeActions,
            stateActions: [],
            profileOverride: route.profile,
            ignoreRules: routeIgnoreRules,
          });
        }
      }
      for (const state of route.states) {
        const safeState = sanitizeFileSegment(state.name);
        const stateViewports = resolveTaskViewports(state.viewports ?? route.viewports);
        const mergedIgnore = [...routeIgnoreRules, ...(state.ignore_rules ?? [])];
        for (const vp of stateViewports) {
          tasks.push({
            routeName: `${route.name}/${state.name}`,
            targetUrl,
            viewport: vp,
            screenshotPath: join(screensDir, `${safeRoute}--${safeState}-${vp}.png`),
            preWaitSelector: route.wait_selector,
            postWaitSelector: state.wait_selector,
            waitMs: state.wait_ms ?? route.wait_ms ?? manifest.wait_ms,
            actions: routeActions,
            stateActions: state.actions,
            profileOverride: state.profile ?? route.profile,
            ignoreRules: mergedIgnore,
          });
        }
      }
    }
  }

  const requestedConcurrency = options.concurrency ?? manifest.concurrency ?? 4;
  const concurrency = Math.max(1, Math.min(12, Math.floor(requestedConcurrency)));
  const orderedResults: (AuditRunEntry | undefined)[] = new Array(tasks.length);
  const browser = await launchChromium();

  try {
    let cursor = 0;
    const workerCount = Math.min(concurrency, tasks.length);

    const runWorker = async (): Promise<void> => {
      while (cursor < tasks.length) {
        const idx = cursor;
        cursor += 1;
        const task = tasks[idx];
        if (!task) continue;

        const dims = VIEWPORT_DIMENSIONS[task.viewport];
        const overrides = resolveRouteOverrides(
          task.targetUrl,
          ctx.projectConfig,
          task.profileOverride,
          task.ignoreRules,
        );
        const taskSelected = selectProfile(
          ctx,
          options.profile ?? overrides.profile ?? manifest.profile,
          "ui",
        );
        const taskBudget = resolveBudget(taskSelected.profile);

        const consoleErrors: string[] = [];
        const networkErrors: string[] = [];
        const browserCtx = await browser.newContext({
          viewport: { width: dims.width, height: dims.height },
          deviceScaleFactor: 2,
          ...(storageStatePath ? { storageState: storageStatePath } : {}),
        });

        try {
          if (initScriptContent) {
            await browserCtx.addInitScript({ content: initScriptContent });
          }
          const page = await browserCtx.newPage();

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
            navResponse = await page.goto(task.targetUrl, {
              waitUntil: "networkidle",
              timeout: 15000,
            });
          } catch {
            navResponse = await page.goto(task.targetUrl, { waitUntil: "load", timeout: 25000 });
            await page.waitForTimeout(400);
          }

          if (task.preWaitSelector) {
            await page.waitForSelector(task.preWaitSelector, { timeout: 10000 }).catch(() => {});
          }

          const viewportTag = `[${task.viewport} ${dims.width}x${dims.height}] `;
          const runActions = (actions: readonly AuditAction[]): Promise<Finding[]> =>
            executeAuditActions({ page, actions, fileLabel: task.routeName, viewportTag });
          const actionFindings = task.actions.length > 0 ? await runActions(task.actions) : [];
          const geometryBefore =
            task.stateActions.length > 0
              ? LayoutGeometrySchema.parse(await page.evaluate(captureLayoutGeometryInPage))
              : null;
          if (task.stateActions.length > 0) {
            actionFindings.push(...(await runActions(task.stateActions)));
          }

          if (task.postWaitSelector) {
            await page.waitForSelector(task.postWaitSelector, { timeout: 10000 }).catch(() => {});
          }
          if (task.waitMs > 0) {
            await page.waitForTimeout(task.waitMs);
          }
          if (geometryBefore) {
            const geometryAfter = LayoutGeometrySchema.parse(
              await page.evaluate(captureLayoutGeometryInPage),
            );
            for (const message of diffLayoutGeometry(geometryBefore, geometryAfter)) {
              actionFindings.push({
                severity: "error",
                rule: COLUMN_BOUNCE_RULE,
                file: task.routeName,
                line: 0,
                message: `${viewportTag}${message} after state actions`,
                fix_hint: RULE_FIX_HINTS[COLUMN_BOUNCE_RULE],
              });
            }
          }

          await page.screenshot({ path: task.screenshotPath, fullPage: false });

          const evalCfg = buildBrowserEvalConfig(taskBudget, {
            label: task.viewport,
            width: dims.width,
            height: dims.height,
          });
          const rawEval: unknown = await page.evaluate(evaluateDomInPage, evalCfg);
          const parsedEval = RawBrowserEvalSchema.parse(rawEval);

          const rawTelemetry: unknown = await page.evaluate(evaluateAuditTelemetryInPage);
          const telemetry = AuditTelemetrySchema.parse(rawTelemetry);

          const rawFindings: Finding[] = [...actionFindings];
          const seenKeys = new Set<string>();
          collectViewportFindings({
            url: task.targetUrl,
            fileLabel: task.routeName,
            viewportTag,
            navStatus: navResponse?.status() ?? null,
            consoleErrors,
            networkErrors,
            parsedEval,
            seenKeys,
            allFindings: rawFindings,
          });

          const runFindings =
            overrides.ignoreRules.size > 0
              ? rawFindings.filter((f) => !overrides.ignoreRules.has(f.rule))
              : rawFindings;

          orderedResults[idx] = {
            route: task.routeName,
            url: task.targetUrl,
            viewport: task.viewport,
            width: dims.width,
            height: dims.height,
            screenshot: task.screenshotPath,
            profile: taskSelected.profile.id,
            ...(overrides.ignoreRules.size > 0
              ? { ignored_rules: [...overrides.ignoreRules].sort() }
              : {}),
            findings: runFindings,
            telemetry,
          };
        } finally {
          await browserCtx.close();
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  } finally {
    await browser.close();
  }

  const runs: AuditRunEntry[] = orderedResults.filter(
    (entry): entry is AuditRunEntry => entry !== undefined,
  );

  const rollup = buildAuditRollup(runs);
  const suggestedRules = generateSuggestedRules(rollup, budget);
  const auditJsonPath = join(outDir, "audit.json");

  const result: AuditResult = {
    manifest: absManifest,
    profile: selected.profile.id,
    strict_public: ctx.strictPublic,
    out_dir: outDir,
    audit_json: auditJsonPath,
    viewports,
    runs,
    rollup,
    suggested_rules: suggestedRules,
  };

  writeFileSync(auditJsonPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  return result;
}

export function formatAuditText(result: AuditResult): string {
  const lines: string[] = [
    `Audit complete [${result.profile}]: ${result.rollup.total_routes} route(s) x ${result.viewports.length} viewport(s) = ${result.rollup.total_runs} run(s)`,
    `Findings: ${result.rollup.error_count} error(s), ${result.rollup.warning_count} warning(s)`,
    `Telemetry: ${result.rollup.distinct_font_families} font family(s), ${result.rollup.distinct_font_sizes} font size(s), ${result.rollup.distinct_border_radii} border radius(es)`,
    `Output: ${result.audit_json}`,
  ];
  if (result.suggested_rules.length > 0) {
    lines.push(`Suggested rules (${result.suggested_rules.length}):`);
    for (const s of result.suggested_rules) {
      lines.push(`  [${s.severity}] ${s.id} - ${s.title} (${s.reason})`);
    }
  } else {
    lines.push("Suggested rules (0): none");
  }
  return `${lines.join("\n")}\n`;
}
