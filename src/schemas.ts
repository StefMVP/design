import { z } from "zod";

export const PLUGIN_API_VERSION = 1 as const;

export const SeveritySchema = z.enum(["error", "warning", "info"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const PluginScopeSchema = z.enum(["core", "global", "org", "project"]);
export type PluginScope = z.infer<typeof PluginScopeSchema>;

export const ProfileModeSchema = z.enum(["utility", "report", "editorial", "domain-media"]);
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

export const STANDARD_VIEWPORT_PRESETS = [
  "desktop",
  "laptop",
  "tablet-landscape",
  "tablet",
  "mobile",
] as const;

export const VIEWPORT_PRESETS = [...STANDARD_VIEWPORT_PRESETS, "mobile-landscape"] as const;

export const ViewportPresetSchema = z.enum(VIEWPORT_PRESETS);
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
    no_left_sidebar: z.boolean().optional(),
    no_filter_pileup: z.boolean().optional(),
    no_desktop_table_overflow: z.boolean().optional(),
    mobile_above_the_fold: z.boolean().optional(),
    required_font_families: z.array(z.string().min(1)).optional(),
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

export const RouteOverrideSchema = z.object({
  pattern: z.string().min(1),
  profile: z.string().min(1).optional(),
  ignore_rules: z.array(z.string().min(1)).default([]),
  reason: z.string().min(1),
});
export type RouteOverride = z.infer<typeof RouteOverrideSchema>;

export const DesignProjectConfigSchema = z
  .object({
    profile: z.string().min(1).optional(),
    strict_public: z.boolean().optional(),
    plugins: ProjectPluginsSectionSchema.optional(),
    rules: z.record(z.string(), z.unknown()).optional(),
    route_overrides: z.array(RouteOverrideSchema).default([]),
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
  src: z.string().default(""),
  playsinline: z.boolean().default(false),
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

export const AuditClickActionSchema = z.object({
  kind: z.literal("click"),
  selector: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  text: z.string().min(1).optional(),
  nth: z.number().int().nonnegative().optional(),
  optional: z.boolean().optional(),
});

export const AuditFillActionSchema = z.object({
  kind: z.literal("fill"),
  selector: z.string().min(1),
  value: z.string(),
  optional: z.boolean().optional(),
});

export const AuditPressActionSchema = z.object({
  kind: z.literal("press"),
  key: z.string().min(1),
});

export const AuditWaitActionSchema = z.object({
  kind: z.literal("wait"),
  ms: z.number().int().nonnegative(),
});

export const AuditWaitSelectorActionSchema = z.object({
  kind: z.literal("wait_selector"),
  selector: z.string().min(1),
  timeout_ms: z.number().int().positive().optional(),
  optional: z.boolean().optional(),
});

export const AuditThemeActionSchema = z.object({
  kind: z.literal("theme"),
  mode: z.enum(["dark", "light"]),
});

export const AuditEvaluateActionSchema = z.object({
  kind: z.literal("evaluate"),
  script: z.string().min(1),
});

export const AuditActionSchema = z
  .discriminatedUnion("kind", [
    AuditClickActionSchema,
    AuditFillActionSchema,
    AuditPressActionSchema,
    AuditWaitActionSchema,
    AuditWaitSelectorActionSchema,
    AuditThemeActionSchema,
    AuditEvaluateActionSchema,
  ])
  .superRefine((action, ctx) => {
    if (action.kind === "click" && !action.selector && !action.role && !action.text) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "click action requires at least one of selector, role, or text",
      });
    }
  });
export type AuditAction = z.infer<typeof AuditActionSchema>;

export const AuditRouteStateSchema = z.object({
  name: z.string().min(1),
  actions: z.array(AuditActionSchema).default([]),
  viewports: z.array(ViewportPresetSchema).min(1).optional(),
  wait_selector: z.string().min(1).optional(),
  wait_ms: z.number().int().nonnegative().optional(),
  profile: z.string().min(1).optional(),
  ignore_rules: z.array(z.string().min(1)).optional(),
});
export type AuditRouteState = z.infer<typeof AuditRouteStateSchema>;

export const AuditRouteSchema = z.object({
  name: z.string().min(1),
  url: z.string().min(1),
  wait_selector: z.string().min(1).optional(),
  wait_ms: z.number().int().nonnegative().optional(),
  viewports: z.array(ViewportPresetSchema).min(1).optional(),
  profile: z.string().min(1).optional(),
  ignore_rules: z.array(z.string().min(1)).optional(),
  actions: z.array(AuditActionSchema).optional(),
  states: z.array(AuditRouteStateSchema).optional(),
  capture_default: z.boolean().optional(),
});
export type AuditRoute = z.infer<typeof AuditRouteSchema>;

export const AuditManifestSchema = z.object({
  out_dir: z.string().min(1).default("audit-out"),
  profile: z.string().min(1).optional(),
  viewports: z
    .array(ViewportPresetSchema)
    .min(1)
    .default(["desktop", "laptop", "tablet-landscape", "tablet", "mobile"]),
  storage_state: z.string().min(1).optional(),
  init_script: z.string().min(1).optional(),
  wait_ms: z.number().int().nonnegative().default(400),
  concurrency: z.number().int().min(1).max(12).optional(),
  routes: z.array(AuditRouteSchema).min(1),
});
export type AuditManifest = z.infer<typeof AuditManifestSchema>;

export const ProtoCalloutSideSchema = z.enum(["left", "right", "auto"]);
export type ProtoCalloutSide = z.infer<typeof ProtoCalloutSideSchema>;

export const ProtoCalloutKindSchema = z.enum(["added", "changed", "removed", "kept"]);
export type ProtoCalloutKind = z.infer<typeof ProtoCalloutKindSchema>;

export const ProtoCalloutSchema = z
  .object({
    num: z.number().int().positive().optional(),
    selector: z.string().min(1).optional(),
    x: z.number().finite().nonnegative().optional(),
    y: z.number().finite().nonnegative().optional(),
    side: ProtoCalloutSideSchema.default("auto"),
    kind: ProtoCalloutKindSchema.default("changed"),
    title: z.string().min(1),
    body: z.string().min(1),
  })
  .superRefine((callout, ctx) => {
    const hasCoords = callout.x !== undefined && callout.y !== undefined;
    if (!callout.selector && !hasCoords) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "callout requires either 'selector' or both 'x' and 'y' coordinates",
      });
    }
  });
export type ProtoCallout = z.infer<typeof ProtoCalloutSchema>;

export const ProtoFrameSchema = z.object({
  id: z
    .string()
    .min(1)
    .regex(
      /^[a-zA-Z0-9_-]+$/,
      "Frame id must contain only letters, digits, hyphens, or underscores",
    ),
  name: z.string().min(1),
  url: z.string().min(1),
  width: z.number().int().positive().default(1440),
  height: z.number().int().positive().default(900),
  wait_ms: z.number().int().nonnegative().default(300),
  wait_selector: z.string().min(1).optional(),
  inject_css: z.string().min(1).optional(),
  inject_js: z.string().min(1).optional(),
  note: z.string().min(1).optional(),
  callouts: z.array(ProtoCalloutSchema).default([]),
});
export type ProtoFrame = z.infer<typeof ProtoFrameSchema>;

export const ProtoManifestSchema = z.object({
  title: z.string().min(1),
  out_dir: z.string().min(1).default("proto-out"),
  storage_state: z.string().min(1).optional(),
  init_script: z.string().min(1).optional(),
  board: z.boolean().default(true),
  frames: z.array(ProtoFrameSchema).min(1),
});
export type ProtoManifest = z.infer<typeof ProtoManifestSchema>;
