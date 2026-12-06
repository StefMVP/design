import { z } from "zod";

export const PLUGIN_API_VERSION = 1 as const;

export const SeveritySchema = z.enum(["error", "warning", "info"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const PluginScopeSchema = z.enum(["core", "global", "org", "project"]);
export type PluginScope = z.infer<typeof PluginScopeSchema>;

export const ProfileModeSchema = z.enum([
  "utility",
  "report",
  "editorial",
  "domain-media",
]);
export type ProfileMode = z.infer<typeof ProfileModeSchema>;

export const FindingSchema = z.object({
  severity: SeveritySchema,
  rule: z.string().min(1),
  file: z.string(),
  line: z.number().int().nonnegative().default(0),
  message: z.string().min(1),
  fix_hint: z.string().optional(),
  plugin_id: z.string().optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const PluginLintSpecSchema = z.object({
  cmd: z.array(z.string().min(1)).min(1),
  hooks: z.array(z.string().min(1)).default([]),
});
export type PluginLintSpec = z.infer<typeof PluginLintSpecSchema>;

export const PluginManifestSchema = z.object({
  id: z.string().min(1),
  version: z.string().default("0.1.0"),
  api_version: z.literal(PLUGIN_API_VERSION),
  scope: z.enum(["global", "org", "project"]),
  hosts: z.array(z.string().min(1)).default([]),
  capabilities: z.array(z.string().min(1)).default([]),
  lint: PluginLintSpecSchema.optional(),
  prompt: z
    .object({
      brief: z.string().min(1).optional(),
    })
    .optional(),
  rules: z
    .object({
      profiles: z.array(z.string().min(1)).optional(),
      profile: z.string().min(1).optional(),
      stylesheet: z.string().min(1).optional(),
      viewer: z.string().min(1).optional(),
    })
    .passthrough()
    .optional(),
  profiles_dir: z.string().optional(),
  assets: z.record(z.string(), z.string()).optional(),
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const TasteProfileIntentSchema = z.object({
  audience: z.string().min(1),
  job: z.string().min(1),
  cadence: z.string().min(1),
  references: z.array(z.string()).default([]),
});

export const TasteProfileBrandSchema = z
  .object({
    official_logo_svg: z.string().optional(),
    logo_rule: z.string().optional(),
    tokens_css: z.string().optional(),
    colors: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

export const TasteProfileHierarchySchema = z
  .object({
    focal_point: z.string().min(1),
    header_style: z.string().min(1),
    grouping: z.array(z.string()).default([]),
  })
  .passthrough();

export const TasteProfileAntiPatternsSchema = z.object({
  ban: z.array(z.string()).default([]),
});

export const ViewportPresetSchema = z.enum(["desktop", "tablet", "mobile"]);
export type ViewportPreset = z.infer<typeof ViewportPresetSchema>;

export const TasteProfileBudgetsSchema = z
  .object({
    theme: z.string().optional(),
    mode: z.string().optional(),
    viewports: z.array(ViewportPresetSchema).min(1).optional(),
    max_header_height_px: z.number().positive().optional(),
    max_font_size_px: z.number().positive().optional(),
    min_content_width_px: z.number().nonnegative().optional(),
    max_hue_buckets: z.number().int().positive().optional(),
    max_sibling_button_ratio: z.number().positive().optional(),
    max_copy_words: z.number().int().positive().optional(),
  })
  .catchall(z.union([z.boolean(), z.number(), z.string(), z.array(z.string())]));

export const TasteProfileSchema = z
  .object({
    id: z.string().min(1),
    mode: ProfileModeSchema,
    intent: TasteProfileIntentSchema,
    brand: TasteProfileBrandSchema.optional(),
    hierarchy: TasteProfileHierarchySchema,
    anti_patterns: TasteProfileAntiPatternsSchema,
    budgets: TasteProfileBudgetsSchema.default({}),
  })
  .passthrough();
export type TasteProfile = z.infer<typeof TasteProfileSchema>;

export const InlinePluginSpecSchema = z.object({
  cmd: z.array(z.string().min(1)).min(1),
  hooks: z.array(z.string().min(1)).default([]),
});
export type InlinePluginSpec = z.infer<typeof InlinePluginSpecSchema>;

export const ProjectPluginsSectionSchema = z
  .object({
    paths: z.array(z.string().min(1)).default([]),
    org_paths: z.array(z.string().min(1)).default([]),
    inline: z.record(z.string(), InlinePluginSpecSchema).default({}),
  })
  .default({ paths: [], org_paths: [], inline: {} });

export const DesignProjectConfigSchema = z
  .object({
    profile: z.string().min(1).optional(),
    strict_public: z.boolean().optional(),
    plugins: ProjectPluginsSectionSchema.optional(),
    rules: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
export type DesignProjectConfig = z.infer<typeof DesignProjectConfigSchema>;

export const DomHeaderInfoSchema = z.object({
  selector: z.string(),
  top: z.number(),
  height: z.number(),
  backgroundImage: z.string(),
});

export const DomImageInfoSchema = z.object({
  src: z.string(),
  alt: z.string(),
  complete: z.boolean(),
  naturalWidth: z.number(),
  naturalHeight: z.number(),
  width: z.number(),
  height: z.number(),
});

export const DomVideoInfoSchema = z.object({
  controls: z.boolean(),
  hasSpeedSelector: z.boolean(),
  speedOptions: z.array(z.string()),
});

export const DomSnapshotSchema = z.object({
  url: z.string(),
  profile: z.string(),
  html: z.string().optional(),
  viewport: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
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
  headers: z.array(DomHeaderInfoSchema),
  images: z.array(DomImageInfoSchema),
  videos: z.array(DomVideoInfoSchema),
  consoleErrors: z.array(z.string()),
  networkErrors: z.array(z.string()),
});
export type DomSnapshot = z.infer<typeof DomSnapshotSchema>;

export const PluginRequestSchema = z.object({
  api_version: z.literal(PLUGIN_API_VERSION),
  hook: z.string().min(1),
  repo_root: z.string(),
  project_config: z.record(z.string(), z.unknown()),
  dom_snapshot: DomSnapshotSchema.nullable(),
  files: z.array(z.string()),
});
export type PluginRequest = z.infer<typeof PluginRequestSchema>;

export const PluginResponseSchema = z.object({
  plugin_id: z.string().default(""),
  findings: z.array(FindingSchema).default([]),
});
export type PluginResponse = z.infer<typeof PluginResponseSchema>;

export type PluginOutcome =
  | { readonly status: "passed"; readonly plugin_id: string }
  | { readonly status: "findings"; readonly plugin_id: string; readonly findings: Finding[] }
  | { readonly status: "failed"; readonly plugin_id: string; readonly message: string }
  | { readonly status: "skipped"; readonly plugin_id: string; readonly reason: string };

export const MediaShotSchema = z.object({
  name: z.string().min(1),
  url: z.string().min(1),
  width: z.number().int().positive().default(1440),
  height: z.number().int().positive().default(900),
  themes: z.array(z.enum(["light", "dark"])).default(["light", "dark"]),
  full_page: z.boolean().default(false),
  formats: z.array(z.enum(["png", "webp"])).default(["png", "webp"]),
  wait_ms: z.number().int().nonnegative().default(200),
});
export type MediaShot = z.infer<typeof MediaShotSchema>;

export const MediaManifestSchema = z.object({
  out_dir: z.string().default("media-out"),
  shots: z.array(MediaShotSchema).min(1),
});
export type MediaManifest = z.infer<typeof MediaManifestSchema>;
