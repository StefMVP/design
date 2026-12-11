import { type ProfileSource, type ResolvedDesignContext, resolveDesignContext } from "./plugins.ts";
import { resolveBudget } from "./profiles.ts";

export type ContextTarget = "ui" | "readme" | "report";

export interface ContextOutput {
  readonly repo_root: string;
  readonly strict_public: boolean;
  readonly target: ContextTarget;
  readonly active_profile: {
    readonly id: string;
    readonly mode: string;
    readonly scope: string;
    readonly source: string;
    readonly focal_point: string;
    readonly header_style: string;
    readonly grouping: readonly string[];
    readonly anti_patterns: readonly string[];
    readonly budgets: {
      readonly max_header_height_px: number;
      readonly max_font_size_px: number;
      readonly min_content_width_px: number;
      readonly max_hue_buckets: number;
      readonly max_sibling_button_ratio: number;
      readonly max_copy_words: number;
      readonly no_left_sidebar?: boolean;
      readonly required_font_families?: readonly string[];
      readonly flags: readonly string[];
    };
    readonly brand_assets: Readonly<Record<string, string>>;
  };
  readonly available_profiles: readonly string[];
  readonly active_plugins: readonly {
    readonly id: string;
    readonly scope: string;
    readonly version: string;
    readonly hooks: readonly string[];
    readonly brief_path: string | null;
  }[];
  readonly plugin_assets: Readonly<Record<string, string>>;
}

function defaultProfileForTarget(target: ContextTarget): string {
  switch (target) {
    case "ui":
      return "dev-utility";
    case "readme":
      return "readme-editorial";
    case "report":
      return "technical-report";
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

export function selectProfile(
  context: ResolvedDesignContext,
  requestedProfile: string | undefined,
  target: ContextTarget,
): ProfileSource {
  const id = requestedProfile ?? context.projectConfig.profile ?? defaultProfileForTarget(target);
  const found = context.profiles.get(id);
  if (!found) {
    const available = [...context.profiles.keys()].sort().join(", ");
    throw new Error(`Unknown profile '${id}'. Available profiles: ${available}`);
  }
  return found;
}

export function buildContextOutput(options: {
  readonly repoRoot: string;
  readonly profile?: string;
  readonly target: ContextTarget;
  readonly strictPublic: boolean;
}): ContextOutput {
  const ctx = resolveDesignContext({
    repoRoot: options.repoRoot,
    strictPublic: options.strictPublic,
  });
  const selected = selectProfile(ctx, options.profile, options.target);
  const budget = resolveBudget(selected.profile);

  const brandAssets: Record<string, string> = {};
  if (selected.profile.brand?.official_logo_svg) {
    brandAssets.official_logo_svg = selected.profile.brand.official_logo_svg;
  }
  if (selected.profile.brand?.tokens_css) {
    brandAssets.tokens_css = selected.profile.brand.tokens_css;
  }

  return {
    repo_root: ctx.repoRoot,
    strict_public: ctx.strictPublic,
    target: options.target,
    active_profile: {
      id: selected.profile.id,
      mode: selected.profile.mode,
      scope: selected.scope,
      source: selected.source,
      focal_point: selected.profile.hierarchy.focal_point,
      header_style: selected.profile.hierarchy.header_style,
      grouping: selected.profile.hierarchy.grouping,
      anti_patterns: selected.profile.anti_patterns.ban,
      budgets: {
        max_header_height_px: budget.maxHeaderHeightPx,
        max_font_size_px: budget.maxFontSizePx,
        min_content_width_px: budget.minContentWidthPx,
        max_hue_buckets: budget.maxHueBuckets,
        max_sibling_button_ratio: budget.maxSiblingButtonRatio,
        max_copy_words: budget.maxCopyWords,
        ...(budget.flags.has("no-left-sidebar") ? { no_left_sidebar: true } : {}),
        ...(budget.requiredFontFamilies.length > 0
          ? { required_font_families: budget.requiredFontFamilies }
          : {}),
        flags: [...budget.flags].sort(),
      },
      brand_assets: brandAssets,
    },
    available_profiles: [...ctx.profiles.keys()].sort(),
    active_plugins: ctx.plugins.map((p) => ({
      id: p.id,
      scope: p.scope,
      version: p.version,
      hooks: p.lint?.hooks ?? [],
      brief_path: p.briefPath,
    })),
    plugin_assets: ctx.assetPaths,
  };
}

export function formatContextText(out: ContextOutput): string {
  const p = out.active_profile;
  const lines: string[] = [
    `profile: ${p.id} (mode=${p.mode}, scope=${p.scope}, target=${out.target})`,
    `strict_public: ${out.strict_public ? "true" : "false"}`,
    `focal_point: ${p.focal_point}`,
    `header_style: ${p.header_style}`,
    `budgets: header<=${p.budgets.max_header_height_px}px font<=${p.budgets.max_font_size_px}px min_width>=${p.budgets.min_content_width_px}px hues<=${p.budgets.max_hue_buckets} btn_ratio<=${p.budgets.max_sibling_button_ratio}x`,
    `flags: ${p.budgets.flags.join(", ") || "none"}`,
  ];

  if (p.budgets.no_left_sidebar) {
    lines.push("no_left_sidebar: true");
  }
  if (p.budgets.required_font_families && p.budgets.required_font_families.length > 0) {
    lines.push(`required_font_families: ${p.budgets.required_font_families.join(", ")}`);
  }

  if (p.grouping.length > 0) {
    lines.push("grouping:");
    for (const g of p.grouping) lines.push(`  - ${g}`);
  }
  if (p.anti_patterns.length > 0) {
    lines.push("ban:");
    for (const b of p.anti_patterns) lines.push(`  - ${b}`);
  }

  const allAssets = { ...out.plugin_assets, ...p.brand_assets };
  const assetEntries = Object.entries(allAssets);
  if (assetEntries.length > 0) {
    lines.push("assets:");
    for (const [k, v] of assetEntries) lines.push(`  - ${k}: ${v}`);
  }

  if (out.active_plugins.length > 0) {
    lines.push(
      `plugins (${out.active_plugins.length}): ${out.active_plugins.map((pl) => `${pl.id}[${pl.scope}]`).join(", ")}`,
    );
    for (const pl of out.active_plugins) {
      if (pl.brief_path) {
        lines.push(`  brief(${pl.id}): ${pl.brief_path}`);
      }
    }
  } else {
    lines.push("plugins (0): none");
  }

  return `${lines.join("\n")}\n`;
}
