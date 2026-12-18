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

export type ThemeMode = "light" | "dark";

export const RAW_UUID_SOURCE = "\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b";

export const VIEWPORT_SCOPED_RULES = new Set([
  "overflow-x",
  "utility/header-height-cap",
  "layout/no-toolbar-wrap",
  "layout/no-filter-pileup",
  "layout/no-desktop-table-overflow",
  "layout/no-table-cell-control-wrap",
  "layout/unstable-table-columns",
  "layout/table-action-alignment",
  "layout/no-placeholder-clip",
  "layout/no-sibling-overlap",
  "layout/no-clipped-controls",
  "layout/hit-target-matches-visual",
  "layout/child-squeezed-below-declared",
  "layout/no-curved-tab-underline",
  "layout/no-control-icon-wrap",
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

export const RULE_FIX_HINTS: Readonly<Record<string, string>> = {
  "layout/no-clipped-controls":
    "Allow controls to wrap, apply min-width: 0, or enable overflow-x: auto instead of clipping interactive controls inside overflow-x: hidden/clip containers",
  "layout/hit-target-matches-visual":
    "Make the interactive element (<a> or <button>) fill the entire visual button/cell surface (e.g. display: block/inline-block with full width/height and move padding onto the interactive element instead of its wrapper)",
  "layout/child-squeezed-below-declared":
    "Give the control or text its declared width: size the parent grid/flex track to fit (or use auto/minmax(max-content, ...)), add flex-shrink: 0 / shrink-0 to fixed-size icon buttons, and let headers, pills, and data-nowrap cells fit their text",
  "layout/unstable-table-columns":
    'Lock interactive matrix columns: table-layout: fixed with <col> widths, and place conditional badges/tags/spinners in a reserved slot or position: absolute so a toggle never moves columns or controls (opt out with data-allow-column-shift="true")',
  "layout/no-column-bounce":
    'Keep table columns, cell controls, and control rows fixed across states: table-layout: fixed with <col> widths, reserved slots for badges/spinners/Saving text, and keep controls mounted (readOnly, not unmounted) while saving (opt out with data-allow-column-shift="true")',
  "layout/no-curved-tab-underline":
    'Set border-radius: 0 on flat bottom-underlined [role="tab"] elements so inherited button rounding does not curve the active underline upward',
  "layout/no-control-icon-wrap":
    "Give controls containing text and an inline <svg> icon display: inline-flex; align-items: center (and flex: 1 on the label or justify-content: space-between on bordered dropdown triggers) so the icon stays vertically centered on the same row and trailing chevrons align to the far right",
  "layout/no-filter-pileup":
    "Collapse stacked filter pills, dropdowns, and search controls onto a single compact row using a Filters button (with active-count badge) opening a popover/sheet, or a single-row horizontal scroll strip",
  "layout/no-desktop-table-overflow":
    "Fit table columns within the viewport on desktop/laptop (>=1200px) and keep key metrics visible on tablet by compacting verbose status pills and folding secondary metadata onto sub-lines instead of forcing wide min-width horizontal scroll",
  "layout/no-table-cell-control-wrap":
    "Keep inline table-cell control clusters on one line (flex-nowrap, tabular-nums, compact icon buttons, or sufficient column width) so multi-digit row numbers or badges do not wrap controls and double row height",
  "layout/table-action-alignment":
    "Assign a fixed width or reserved slot to variable-width sibling action buttons (e.g. Edit vs Unlock & Edit) so repeated actions like Delete align vertically down the column",
  "layout/no-placeholder-clip":
    "Shorten the input placeholder (e.g. use a compact glyph like '↵ 09:44') or widen the input so format hints do not clip inside narrow controls",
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

const LayoutTableSchema = z.object({
  key: z.string(),
  label: z.string(),
  tableLayout: z.string(),
  width: z.number(),
  columns: z.array(z.object({ label: z.string(), left: z.number(), width: z.number() })),
  rows: z.array(
    z.object({
      key: z.string(),
      height: z.number(),
      controlSig: z.string(),
      controls: z.array(
        z.object({ col: z.number(), id: z.string(), cx: z.number(), cy: z.number() }),
      ),
    }),
  ),
});

export const LayoutGeometrySchema = z.object({
  page: z.string(),
  tables: z.array(LayoutTableSchema),
  groups: z.array(
    z.object({
      key: z.string(),
      width: z.number(),
      height: z.number(),
      controls: z.array(z.string()),
      toggles: z.array(z.string()),
      expanded: z.boolean(),
    }),
  ),
});
export type LayoutGeometry = z.infer<typeof LayoutGeometrySchema>;

export const COLUMN_BOUNCE_RULE = "layout/no-column-bounce";
const BOUNCE_TOLERANCE_PX = 1;

const signedPx = (n: number): string => `${n > 0 ? "+" : ""}${Math.round(n)}px`;

/**
 * Compare layout geometry captured before and after a `design audit` state's actions
 * on the same page. Tables match by context + header signature, rows by key, groups by
 * id. A table whose own width changed (container resize, scrollbar) is skipped, and a
 * row or group whose set of controls changed (fields added/removed, expanded) is skipped,
 * so modals, navigation and progressive disclosure do not report.
 */
export function diffLayoutGeometry(before: LayoutGeometry, after: LayoutGeometry): string[] {
  if (before.page !== after.page) return [];
  const msgs: string[] = [];
  const beforeTables = new Map(before.tables.map((t) => [t.key, t]));
  for (const t of after.tables) {
    const b = beforeTables.get(t.key);
    if (!b || Math.abs(b.width - t.width) > BOUNCE_TOLERANCE_PX) continue;
    const name = `table "${t.label}" (table-layout: ${t.tableLayout})`;
    const colShifts: string[] = [];
    t.columns.forEach((col, i) => {
      const prev = b.columns[i];
      if (!prev) return;
      const dl = col.left - prev.left;
      const dw = col.width - prev.width;
      if (Math.abs(dl) <= BOUNCE_TOLERANCE_PX && Math.abs(dw) <= BOUNCE_TOLERANCE_PX) return;
      const parts = [
        Math.abs(dw) > BOUNCE_TOLERANCE_PX
          ? `width ${Math.round(prev.width)}→${Math.round(col.width)}px (${signedPx(dw)})`
          : "",
        Math.abs(dl) > BOUNCE_TOLERANCE_PX ? `left ${signedPx(dl)}` : "",
      ].filter(Boolean);
      colShifts.push(`"${col.label || `column ${i + 1}`}" ${parts.join(", ")}`);
    });
    if (colShifts.length > 0) {
      msgs.push(`${name} columns bounce: ${colShifts.slice(0, 6).join("; ")}`);
    }

    const beforeRows = new Map(b.rows.map((r) => [r.key, r]));
    const ctlShifts: string[] = [];
    const rowShifts: string[] = [];
    for (const row of t.rows) {
      const prev = beforeRows.get(row.key);
      if (!prev || prev.controlSig !== row.controlSig) continue;
      const dh = row.height - prev.height;
      if (Math.abs(dh) > BOUNCE_TOLERANCE_PX) {
        rowShifts.push(`row "${row.key}" ${Math.round(prev.height)}→${Math.round(row.height)}px`);
      }
      for (const ctl of row.controls) {
        const pc = prev.controls.find((c) => c.col === ctl.col && c.id === ctl.id);
        if (!pc) continue;
        const dx = ctl.cx - pc.cx;
        const dy = ctl.cy - pc.cy;
        if (Math.abs(dx) <= BOUNCE_TOLERANCE_PX && Math.abs(dy) <= BOUNCE_TOLERANCE_PX) continue;
        const colLabel = t.columns[ctl.col]?.label || `column ${ctl.col + 1}`;
        const dirs = [
          Math.abs(dx) > BOUNCE_TOLERANCE_PX ? `x ${signedPx(dx)}` : "",
          Math.abs(dy) > BOUNCE_TOLERANCE_PX ? `y ${signedPx(dy)}` : "",
        ].filter(Boolean);
        ctlShifts.push(`row "${row.key}" "${colLabel}" ${dirs.join(", ")}`);
      }
    }
    if (ctlShifts.length > 0) {
      msgs.push(
        `${name} cell controls shift: ${ctlShifts.slice(0, 4).join("; ")}${ctlShifts.length > 4 ? ` (+${ctlShifts.length - 4} more)` : ""}`,
      );
    }
    if (rowShifts.length > 0) {
      msgs.push(
        `${name} row height bounces: ${rowShifts.slice(0, 4).join("; ")}${rowShifts.length > 4 ? ` (+${rowShifts.length - 4} more)` : ""}`,
      );
    }
  }

  const beforeGroups = new Map(before.groups.map((g) => [g.key, g]));
  for (const g of after.groups) {
    const prev = beforeGroups.get(g.key);
    if (!prev || prev.expanded || g.expanded || prev.controls.length === 0) continue;
    const dh = g.height - prev.height;
    const dw = g.width - prev.width;
    if (prev.controls.join(",") !== g.controls.join(",")) {
      // Save/busy state that unmounts the toggles (e.g. a checkbox stack swapped for
      // a read-only "—") and collapses the row. Progressive disclosure keeps the
      // toggle that was clicked, so it does not match.
      const added = g.controls.filter((c) => !prev.controls.includes(c));
      const lostAllToggles =
        prev.toggles.length > 0 && prev.toggles.every((t) => !g.toggles.includes(t));
      if (added.length === 0 && lostAllToggles && dh < -BOUNCE_TOLERANCE_PX) {
        msgs.push(
          `control group ${g.key} collapses ${Math.round(prev.height)}→${Math.round(g.height)}px: ${prev.controls.length - g.controls.length} control(s) unmounted, including every toggle (${prev.toggles.slice(0, 3).join(", ")})`,
        );
      }
      continue;
    }
    if (Math.abs(dh) <= BOUNCE_TOLERANCE_PX && Math.abs(dw) <= BOUNCE_TOLERANCE_PX) continue;
    const parts = [
      Math.abs(dh) > BOUNCE_TOLERANCE_PX
        ? `height ${Math.round(prev.height)}→${Math.round(g.height)}px`
        : "",
      Math.abs(dw) > BOUNCE_TOLERANCE_PX
        ? `width ${Math.round(prev.width)}→${Math.round(g.width)}px`
        : "",
    ].filter(Boolean);
    msgs.push(`control group ${g.key} bounces with the same controls: ${parts.join(", ")}`);
  }
  return msgs.slice(0, 8);
}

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

const STRING_LITERAL_RE = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
const JSX_TEXT_RE = />([^<>]*)</g;
const CSS_RULE_RE = /([^{}]+)\{([^{}]*)\}/g;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next"]);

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
  canvasBg: RgbaColor = { r: 255, g: 255, b: 255, a: 1 },
): Finding[] {
  const findings: Finding[] = [];
  const seen = new Set<string>();

  for (const s of samples) {
    if (s.overBgImage && s.bgStack.length === 0) continue;
    const fg = parseCssColor(s.color);
    if (!fg || fg.a < 0.05) continue;

    // bgStack is ordered from innermost ancestor to outermost (body/html).
    // Composite from outermost over canvasBg down to innermost.
    let bg: RgbaColor = canvasBg;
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
  readonly theme?: ThemeMode;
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
    theme = "light",
    seenKeys,
    allFindings,
  } = options;

  const isDark = theme === "dark";
  const pushFinding = (f: Finding): void => {
    const useTag = VIEWPORT_SCOPED_RULES.has(f.rule) || (isDark && f.rule === "wcag/text-contrast");
    const prefix = useTag ? viewportTag : "";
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

  const canvasBg: RgbaColor = isDark
    ? { r: 11, g: 21, b: 36, a: 1 }
    : { r: 255, g: 255, b: 255, a: 1 };
  for (const cf of evaluateContrastSamples(parsedEval.contrastSamples, fileLabel, canvasBg)) {
    pushFinding(cf);
  }

  return { hasHttpError: hasHttpStatusError || hasDomHttpError };
}
