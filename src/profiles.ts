import type { TasteProfile, ViewportPreset } from "./schemas.ts";

export const VIEWPORT_DIMENSIONS: Readonly<
  Record<ViewportPreset, { readonly width: number; readonly height: number }>
> = {
  desktop: { width: 1440, height: 900 },
  laptop: { width: 1280, height: 800 },
  "tablet-landscape": { width: 1024, height: 768 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
  "mobile-landscape": { width: 844, height: 390 },
};

export type BudgetFlag =
  | "tabular-nums"
  | "no-kpi-card-row"
  | "no-decorative-header-photo"
  | "no-caption-slop"
  | "require-structural-visual"
  | "no-eyebrows"
  | "no-left-sidebar"
  | "no-filter-pileup"
  | "no-desktop-table-overflow"
  | "mobile-above-the-fold";

export interface ResolvedBudget {
  readonly viewports: readonly ViewportPreset[];
  readonly maxHeaderHeightPx: number;
  readonly maxFontSizePx: number;
  readonly minContentWidthPx: number;
  readonly maxHueBuckets: number;
  readonly maxSiblingButtonRatio: number;
  readonly maxCopyWords: number;
  readonly requiredFontFamilies: readonly string[];
  readonly flags: ReadonlySet<BudgetFlag>;
}

export const CORE_PROFILES: ReadonlyMap<string, TasteProfile> = new Map<string, TasteProfile>([
  [
    "dev-utility",
    {
      id: "dev-utility",
      mode: "utility",
      intent: {
        audience: "Developer or operator running a high-frequency local or web utility.",
        job: "Spot blocking errors, inspect exact context, and act quickly.",
        cadence: "Daily utility optimized for scanability and compact density.",
        references: ["Compact issue lists", "Command palettes", "Check status views"],
      },
      hierarchy: {
        focal_point: "Primary actionable row or error with direct fix action.",
        header_style: "Single compact top bar (<= 88px) with status and primary action.",
        grouping: [
          "Place summary counts in one compact inline strip rather than a row of bordered KPI cards.",
          "Keep findings in a compact scannable list or table.",
        ],
      },
      anti_patterns: {
        ban: [
          "Row of 3+ equal-weight bordered KPI stat cards",
          "Oversized header (> 88px) or decorative header photography",
          "Giant display numbers (> 28px)",
          "Filler coaching captions",
        ],
      },
      budgets: {
        theme: "light",
        max_header_height_px: 88,
        max_font_size_px: 28,
        max_hue_buckets: 2,
        max_sibling_button_ratio: 2.4,
        tabular_nums: true,
        no_kpi_card_row: true,
        no_decorative_header_photo: true,
        no_caption_slop: true,
        no_eyebrows: true,
      },
    },
  ],
  [
    "mobile-triage",
    {
      id: "mobile-triage",
      mode: "utility",
      intent: {
        audience: "Operator triaging urgent approvals or alerts on a mobile screen.",
        job: "Act on 1-3 urgent items with one thumb in seconds.",
        cadence: "Quick mobile glances with crisp card boundaries.",
        references: ["Quiet mobile inbox hierarchy"],
      },
      hierarchy: {
        focal_point: "Active actionable cards with matched action button proportions.",
        header_style: "Compact single-row header (<= 96px) with status and filter toggle.",
        grouping: [
          "Keep every actionable item clearly separated as its own card.",
          "Match sibling action button widths within a 2.0x ratio.",
        ],
      },
      anti_patterns: {
        ban: [
          "Mismatched sibling button widths (> 2.0x ratio)",
          "Decorative background images behind utility text",
          "Filler section labels",
        ],
      },
      budgets: {
        theme: "dark-or-light-clean",
        max_header_height_px: 96,
        max_font_size_px: 28,
        max_hue_buckets: 2,
        max_sibling_button_ratio: 2.0,
        tabular_nums: true,
        no_kpi_card_row: true,
        no_decorative_header_photo: true,
        no_caption_slop: true,
        no_eyebrows: true,
      },
    },
  ],
  [
    "technical-report",
    {
      id: "technical-report",
      mode: "report",
      intent: {
        audience: "Technical reviewer inspecting an audit, benchmark, or architecture decision.",
        job: "Read the decision immediately, verify measured data visually, and inspect actions.",
        cadence: "Wide desktop review with high visual clarity and scannable evidence.",
        references: ["Analytical diagrams", "Technical documentation"],
      },
      hierarchy: {
        focal_point: "Compact decision summary paired with purposeful structural visuals.",
        header_style: "Compact top bar (<= 88px) with title, timestamp, and verdict.",
        grouping: [
          "Use wide desktop layout (>= 1040px content width).",
          "Include at least one structural SVG, chart, or visual (>= 260x90).",
          "Fold raw evidence into collapsed <details> sections.",
        ],
      },
      anti_patterns: {
        ban: [
          "Giant display numbers (> 28px) or oversized header (> 88px)",
          "Decorative photography header",
          "Row of 3+ equal bordered KPI stat cards",
          "Narrow prose-only column (< 1040px)",
        ],
      },
      budgets: {
        theme: "light",
        max_header_height_px: 88,
        max_font_size_px: 28,
        min_content_width_px: 1040,
        max_hue_buckets: 2,
        max_sibling_button_ratio: 2.4,
        require_structural_visual: true,
        tabular_nums: true,
        no_kpi_card_row: true,
        no_decorative_header_photo: true,
        no_caption_slop: true,
        no_eyebrows: true,
      },
    },
  ],
  [
    "readme-editorial",
    {
      id: "readme-editorial",
      mode: "editorial",
      intent: {
        audience: "Developer landing on a repository for the first time.",
        job: "Understand what the tool does in under 3 seconds.",
        cadence: "First impression showcase with restrained copy and clear visual proof.",
        references: ["Editorial hardware and software covers"],
      },
      hierarchy: {
        focal_point: "One clear visual focal point paired with concise typography.",
        header_style: "Editorial cover with restrained headline and compact proof.",
        grouping: ["Keep copy tight with zero eyebrows and zero feature tag soup."],
      },
      anti_patterns: {
        ban: [
          "Eyebrow pills or badge stacks",
          "Multi-sentence marketing paragraphs",
          "Overlapping screenshots",
        ],
      },
      budgets: {
        mode: "editorial",
        max_header_height_px: 999,
        max_font_size_px: 72,
        max_hue_buckets: 2,
        max_sibling_button_ratio: 3.0,
        max_copy_words: 25,
        no_kpi_card_row: true,
        no_eyebrows: true,
        no_caption_slop: true,
      },
    },
  ],
]);

function readBoolBudget(budgets: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const val = budgets[key];
  return typeof val === "boolean" ? val : fallback;
}

export function resolveBudget(profile: TasteProfile): ResolvedBudget {
  const b = profile.budgets;
  const flags = new Set<BudgetFlag>();

  if (readBoolBudget(b, "tabular_nums", true)) flags.add("tabular-nums");
  if (readBoolBudget(b, "no_kpi_card_row", profile.mode !== "editorial")) {
    flags.add("no-kpi-card-row");
  }
  if (readBoolBudget(b, "no_decorative_header_photo", profile.mode !== "editorial")) {
    flags.add("no-decorative-header-photo");
  }
  if (readBoolBudget(b, "no_caption_slop", true)) flags.add("no-caption-slop");
  if (readBoolBudget(b, "require_structural_visual", profile.mode === "report")) {
    flags.add("require-structural-visual");
  }
  if (readBoolBudget(b, "no_eyebrows", true)) flags.add("no-eyebrows");
  if (readBoolBudget(b, "no_left_sidebar", false)) flags.add("no-left-sidebar");
  if (readBoolBudget(b, "no_filter_pileup", profile.mode === "utility")) {
    flags.add("no-filter-pileup");
  }
  if (readBoolBudget(b, "no_desktop_table_overflow", profile.mode === "utility")) {
    flags.add("no-desktop-table-overflow");
  }
  if (readBoolBudget(b, "mobile_above_the_fold", profile.mode === "utility")) {
    flags.add("mobile-above-the-fold");
  }

  const defaultMaxHeader =
    profile.mode === "editorial" ? 999 : profile.mode === "domain-media" ? 120 : 88;
  const defaultMaxFont =
    profile.mode === "editorial" ? 72 : profile.mode === "domain-media" ? 26 : 28;
  const defaultMinWidth = profile.mode === "report" ? 1040 : 0;
  const defaultMaxHues = profile.mode === "domain-media" ? 3 : 2;
  const defaultMaxBtnRatio = profile.mode === "editorial" ? 3.0 : 2.4;

  const defaultViewports: readonly ViewportPreset[] =
    profile.id === "mobile-triage"
      ? ["mobile"]
      : profile.mode === "report" || profile.mode === "editorial"
        ? ["desktop"]
        : ["desktop", "mobile"];

  return {
    viewports: b.viewports ?? defaultViewports,
    maxHeaderHeightPx: b.max_header_height_px ?? defaultMaxHeader,
    maxFontSizePx: b.max_font_size_px ?? defaultMaxFont,
    minContentWidthPx: b.min_content_width_px ?? defaultMinWidth,
    maxHueBuckets: b.max_hue_buckets ?? defaultMaxHues,
    maxSiblingButtonRatio: b.max_sibling_button_ratio ?? defaultMaxBtnRatio,
    maxCopyWords: b.max_copy_words ?? 25,
    requiredFontFamilies: b.required_font_families ?? [],
    flags,
  };
}
