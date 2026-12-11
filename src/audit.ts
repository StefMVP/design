import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { launchChromium } from "./browser.ts";
import { selectProfile } from "./context.ts";
import { resolveDesignContext } from "./plugins.ts";
import { type ResolvedBudget, resolveBudget, VIEWPORT_DIMENSIONS } from "./profiles.ts";
import { AuditManifestSchema, type Finding, type ViewportPreset } from "./schemas.ts";
import { collectViewportFindings, RawBrowserEvalSchema } from "./ui-rules.ts";
import { buildBrowserEvalConfig, evaluateDomInPage } from "./ui-snapshot.ts";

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
    const r = el.getBoundingClientRect();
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

export async function runAudit(options: {
  readonly manifestPath: string;
  readonly cwd: string;
  readonly outDir?: string;
  readonly viewports?: readonly ViewportPreset[];
  readonly storageState?: string;
  readonly profile?: string;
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

  const runs: AuditRunEntry[] = [];
  const browser = await launchChromium();
  try {
    for (const route of manifest.routes) {
      const targetUrl = resolveRouteUrl(route.url, manifestDir);
      const safeRoute = sanitizeFileSegment(route.name);

      for (const vp of viewports) {
        const dims = VIEWPORT_DIMENSIONS[vp];
        const consoleErrors: string[] = [];
        const networkErrors: string[] = [];
        const browserCtx = await browser.newContext({
          viewport: { width: dims.width, height: dims.height },
          deviceScaleFactor: 2,
          ...(storageStatePath ? { storageState: storageStatePath } : {}),
        });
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
          navResponse = await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 15000 });
        } catch {
          navResponse = await page.goto(targetUrl, { waitUntil: "load", timeout: 25000 });
          await page.waitForTimeout(400);
        }

        if (route.wait_selector) {
          await page.waitForSelector(route.wait_selector, { timeout: 10000 }).catch(() => {});
        }
        if (manifest.wait_ms > 0) {
          await page.waitForTimeout(manifest.wait_ms);
        }

        const screenshotPath = join(screensDir, `${safeRoute}-${vp}.png`);
        await page.screenshot({ path: screenshotPath, fullPage: false });

        const evalCfg = buildBrowserEvalConfig(budget, {
          label: vp,
          width: dims.width,
          height: dims.height,
        });
        const rawEval: unknown = await page.evaluate(evaluateDomInPage, evalCfg);
        const parsedEval = RawBrowserEvalSchema.parse(rawEval);

        const rawTelemetry: unknown = await page.evaluate(evaluateAuditTelemetryInPage);
        const telemetry = AuditTelemetrySchema.parse(rawTelemetry);

        const runFindings: Finding[] = [];
        const seenKeys = new Set<string>();
        const viewportTag = `[${vp} ${dims.width}x${dims.height}] `;
        collectViewportFindings({
          url: targetUrl,
          fileLabel: route.name,
          viewportTag,
          navStatus: navResponse?.status() ?? null,
          consoleErrors,
          networkErrors,
          parsedEval,
          seenKeys,
          allFindings: runFindings,
        });

        runs.push({
          route: route.name,
          url: targetUrl,
          viewport: vp,
          width: dims.width,
          height: dims.height,
          screenshot: screenshotPath,
          findings: runFindings,
          telemetry,
        });

        await browserCtx.close();
      }
    }
  } finally {
    await browser.close();
  }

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
