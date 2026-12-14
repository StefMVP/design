import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { resolveDesignContext } from "./plugins.ts";
import type { Finding } from "./schemas.ts";

const FOLIO_BASE_URL = "http://127.0.0.1:7795/reports?r=";

const ToneSchema = z.enum(["neutral", "accent", "good", "bad"]);

const ReportProfileSchema = z.enum(["technical-report", "visual-review", "walkthrough"]);
export type ReportProfile = z.infer<typeof ReportProfileSchema>;

const AudienceSchema = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional();
type AudienceFilter = z.infer<typeof AudienceSchema>;

const CalloutObjectSchema = z.object({
  title: z.string().min(1).optional(),
  text: z.string().min(1),
  tone: ToneSchema.default("accent"),
  audience: AudienceSchema,
});

const CalloutSchema = z.union([z.string().min(1), CalloutObjectSchema]);

const StripItemSchema = z.object({
  label: z.string().min(1),
  value: z.union([z.string().min(1), z.number()]),
  tone: z.enum(["good", "bad"]).optional(),
});

const TopLevelStripSchema = z.union([
  z.array(StripItemSchema).min(1),
  z.object({
    items: z.array(StripItemSchema).min(1),
    audience: AudienceSchema,
  }),
]);

const CompareMediaSchema = z.object({
  src: z.string().min(1),
  alt: z.string().min(1),
  label: z.string().min(1).optional(),
});

const BarRowSchema = z.object({
  label: z.string().min(1),
  value: z.number().finite().nonnegative(),
  display: z.string().min(1),
  before: z.boolean().default(false),
});

const CardItemSchema = z.object({
  title: z.string().min(1),
  summary: z.string().min(1).optional(),
  svg: z.string().min(1).optional(),
  bars: z.array(BarRowSchema).min(1).optional(),
  bars_max: z.number().positive().optional(),
  body: z.string().min(1).optional(),
});

const TableColumnSchema = z.union([
  z.string().min(1),
  z.object({
    label: z.string().min(1),
    numeric: z.boolean().default(false),
  }),
]);

const TableCellSchema = z.union([z.string(), z.number()]);

const InnerBlockSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("callout"),
    title: z.string().min(1).optional(),
    text: z.string().min(1),
    tone: ToneSchema.default("accent"),
    audience: AudienceSchema,
  }),
  z.object({
    kind: z.literal("strip"),
    items: z.array(StripItemSchema).min(1),
    audience: AudienceSchema,
  }),
  z.object({
    kind: z.literal("text"),
    heading: z.string().min(1).optional(),
    paragraphs: z.array(z.string().min(1)).min(1),
    audience: AudienceSchema,
  }),
  z.object({
    kind: z.literal("cards"),
    heading: z.string().min(1).optional(),
    cards: z.array(CardItemSchema).min(1),
    audience: AudienceSchema,
  }),
  z.object({
    kind: z.literal("bars"),
    heading: z.string().min(1).optional(),
    rows: z.array(BarRowSchema).min(1),
    max: z.number().positive().optional(),
    audience: AudienceSchema,
  }),
  z.object({
    kind: z.literal("table"),
    heading: z.string().min(1).optional(),
    columns: z.array(TableColumnSchema).min(1),
    rows: z.array(z.array(TableCellSchema)),
    audience: AudienceSchema,
  }),
  z.object({
    kind: z.literal("list"),
    heading: z.string().min(1).optional(),
    ordered: z.boolean().default(false),
    items: z.array(z.string().min(1)).min(1),
    audience: AudienceSchema,
  }),
  z.object({
    kind: z.literal("image"),
    heading: z.string().min(1).optional(),
    src: z.string().min(1),
    alt: z.string().min(1),
    caption: z.string().min(1).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    audience: AudienceSchema,
  }),
  z.object({
    kind: z.literal("compare"),
    heading: z.string().min(1).optional(),
    note: z.string().min(1).optional(),
    before: CompareMediaSchema,
    after: CompareMediaSchema,
    audience: AudienceSchema,
  }),
  z.object({
    kind: z.literal("video"),
    heading: z.string().min(1).optional(),
    src: z.string().min(1),
    caption: z.string().min(1).optional(),
    poster: z.string().min(1).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    audience: AudienceSchema,
  }),
  z.object({
    kind: z.literal("code"),
    heading: z.string().min(1).optional(),
    code: z.string(),
    audience: AudienceSchema,
  }),
]);

const DetailsBlockSchema = z.object({
  kind: z.literal("details"),
  summary: z.string().min(1),
  open: z.boolean().default(false),
  blocks: z.array(InnerBlockSchema).min(1),
  audience: AudienceSchema,
});

const SectionBlockSchema = z.union([InnerBlockSchema, DetailsBlockSchema]);

export const ReportSpecSchema = z.object({
  title: z.string().min(1),
  profile: ReportProfileSchema.default("technical-report"),
  timestamp: z.string().min(1).optional(),
  verdict: z.string().min(1).optional(),
  callout: CalloutSchema.optional(),
  strip: TopLevelStripSchema.optional(),
  sections: z.array(SectionBlockSchema).default([]),
});

export type ReportSpec = z.infer<typeof ReportSpecSchema>;
type InnerBlock = z.infer<typeof InnerBlockSchema>;
type SectionBlock = z.infer<typeof SectionBlockSchema>;
type BarRow = z.infer<typeof BarRowSchema>;
type StripItem = z.infer<typeof StripItemSchema>;
type CalloutObject = z.infer<typeof CalloutObjectSchema>;

export type ReportVideoMode = "sidecar" | "inline";
export type ReportImageMode = "auto" | "inline";

export const IMAGE_SIDECAR_THRESHOLD_BYTES = 256 * 1024;

export interface SidecarAssetEntry {
  readonly sourcePath: string;
  readonly relPath: string;
  readonly destPath: string;
}

export type SidecarVideoEntry = SidecarAssetEntry;
export type SidecarImageEntry = SidecarAssetEntry;

export interface ReportBuildResult {
  readonly spec: string;
  readonly out: string;
  readonly profile: ReportProfile;
  readonly audience: string | null;
  readonly folio_id: string;
  readonly folio_url: string;
  readonly stylesheet_source: "plugin:html-report-kit" | "builtin-fallback";
  readonly embedded_images: number;
  readonly image_mode: ReportImageMode;
  readonly sidecar_images: readonly string[];
  readonly video_mode: ReportVideoMode;
  readonly sidecar_videos: readonly string[];
  readonly lint_ran: boolean;
  readonly findings: readonly Finding[];
}

const BUILTIN_REPORT_KIT_CSS = `/* Built-in light-mode fallback report styles (standalone when html-report-kit plugin is absent). */
:root {
  color-scheme: light;
  --bg: #ffffff;
  --surface: #f7f7f8;
  --ink: #16181d;
  --muted: #5b616e;
  --rule: #e3e5e9;
  --accent: #2557d6;
  --good: #1f7a4d;
  --bad: #b42318;
  --radius: 6px;
  --font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--ink); }
body { font: 14px/1.5 var(--font); font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased; }
.bar {
  display: flex; align-items: center; gap: 16px;
  max-height: 76px; padding: 14px 32px;
  border-bottom: 1px solid var(--rule); background: var(--bg);
}
.bar h1 { margin: 0; font-size: 18px; font-weight: 600; line-height: 1.3; white-space: nowrap; }
.bar time { color: var(--muted); font-size: 13px; white-space: nowrap; }
.bar .verdict { margin-left: auto; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wrap { width: 100%; max-width: 1200px; min-width: min(1140px, 100%); margin: 0 auto; padding: 24px 32px 48px; }
@media (max-width: 1200px) { .wrap { min-width: 0; padding: 20px; } .bar { padding: 12px 20px; } }
h2 { margin: 28px 0 10px; font-size: 16px; font-weight: 600; }
h3 { margin: 18px 0 8px; font-size: 14px; font-weight: 600; }
p, ul, ol { margin: 0 0 10px; max-width: 80ch; }
a { color: var(--accent); }
code, pre { font-family: var(--mono); font-size: 12.5px; }
pre { margin: 0 0 12px; padding: 12px; overflow-x: auto; background: var(--surface); border: 1px solid var(--rule); border-radius: var(--radius); }
.strip { display: flex; flex-wrap: wrap; gap: 0; margin: 0 0 16px; border-top: 1px solid var(--rule); border-bottom: 1px solid var(--rule); }
.strip > * { padding: 8px 16px; font-size: 13px; color: var(--muted); border-right: 1px solid var(--rule); }
.strip > *:first-child { padding-left: 0; }
.strip > *:last-child { border-right: 0; }
.strip b { color: var(--ink); font-weight: 600; font-size: 14px; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; margin: 0 0 16px; }
.card { padding: 16px; background: var(--bg); border: 1px solid var(--rule); border-radius: var(--radius); }
.card > h3:first-child { margin-top: 0; }
.card svg { display: block; width: 100%; height: auto; }
svg text { font-family: var(--font); font-size: 12px; fill: var(--ink); }
svg .muted { fill: var(--muted); }
svg .node { fill: var(--surface); stroke: var(--rule); }
svg .edge { stroke: var(--muted); fill: none; }
.bars { display: grid; gap: 6px; }
.bars .row { display: grid; grid-template-columns: 160px 1fr 72px; align-items: center; gap: 10px; font-size: 13px; }
.bars i { display: block; height: 10px; width: calc(var(--v, 0) * 100%); background: var(--accent); border-radius: 2px; }
.bars i.before { background: #b8bfcc; }
.bars b { text-align: right; font-weight: 600; }
table { width: 100%; border-collapse: collapse; margin: 0 0 16px; font-size: 13px; }
th, td { padding: 7px 10px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--rule); }
th { font-weight: 600; color: var(--muted); }
td.num, th.num { text-align: right; }
.good { color: var(--good); }
.bad { color: var(--bad); }
details { margin: 12px 0; border: 1px solid var(--rule); border-radius: var(--radius); }
details > summary { padding: 8px 12px; cursor: pointer; font-weight: 600; }
details > :not(summary) { margin: 0 12px 12px; }
img, video { max-width: 100%; height: auto; border: 1px solid var(--rule); border-radius: var(--radius); }`;

const REPORT_BUILD_SUPPLEMENT_CSS = `/* report-build semantic helpers */
.callout { margin: 0 0 16px; padding: 10px 14px; background: var(--surface); border: 1px solid var(--rule); border-left: 3px solid var(--accent); border-radius: var(--radius); }
.callout.tone-neutral { border-left-color: var(--muted); }
.callout.tone-good { border-left-color: var(--good); }
.callout.tone-bad { border-left-color: var(--bad); }
.callout-title { font-weight: 600; margin: 0 0 4px; }
.callout p:last-child { margin-bottom: 0; }
.card-summary { color: var(--muted); font-size: 13px; margin: 0 0 10px; }
.card-body { margin: 10px 0 0; font-size: 13px; }
figure.media-block { margin: 0 0 16px; }
figure.media-block figcaption { margin-top: 6px; font-size: 13px; color: var(--muted); }
.video-controls { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 13px; color: var(--muted); }
.video-controls select { font: inherit; color: var(--ink); background: var(--bg); border: 1px solid var(--rule); border-radius: var(--radius); padding: 4px 8px; min-height: 28px; }
.compare-note { color: var(--muted); font-size: 13px; margin: 0 0 10px; }
.compare-block { margin: 0 0 24px; }
.compare-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 0 0 10px; }
.compare-tabs { display: inline-flex; gap: 2px; padding: 2px; background: var(--surface); border: 1px solid var(--rule); border-radius: var(--radius); }
.compare-tab { border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 12.5px; font-weight: 500; padding: 5px 12px; border-radius: 4px; cursor: pointer; min-height: 28px; }
.compare-tab:hover { color: var(--ink); }
.compare-tab[aria-pressed="true"] { background: var(--bg); color: var(--ink); font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06); }
.compare-hint { font-size: 12px; color: var(--muted); }
.compare-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin: 0; }
.compare-grid[data-mode="before"], .compare-grid[data-mode="after"] { grid-template-columns: 1fr; }
.compare-grid[data-mode="before"] .compare-pane[data-role="after"], .compare-grid[data-mode="after"] .compare-pane[data-role="before"] { display: none; }
.compare-pane { margin: 0; padding: 12px; background: var(--surface); border: 1px solid var(--rule); border-radius: var(--radius); }
.compare-label { font-size: 13px; font-weight: 600; color: var(--ink); margin: 0 0 8px; }
.compare-pane img { display: block; width: 100%; height: auto; }
.compare-pane img[data-zoomable] { cursor: zoom-in; }
@media (max-width: 720px) { .compare-grid { grid-template-columns: 1fr; } }
.report-lightbox { position: fixed; inset: 0; z-index: 9999; display: flex; align-items: center; justify-content: center; padding: 20px; background: rgba(22, 24, 29, 0.84); overflow: auto; }
.report-lightbox[hidden] { display: none; }
.report-lightbox-panel { background: var(--bg); border: 1px solid var(--rule); border-radius: var(--radius); max-width: calc(100vw - 40px); width: max-content; overflow: hidden; box-shadow: 0 12px 36px rgba(0, 0, 0, 0.28); }
.report-lightbox-bar { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--rule); background: var(--surface); font-size: 13px; }
.report-lightbox-caption { font-weight: 600; color: var(--ink); margin-right: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.report-lightbox-btn { border: 1px solid var(--rule); background: var(--bg); color: var(--ink); font: inherit; font-size: 12px; font-weight: 500; padding: 4px 10px; border-radius: 4px; cursor: pointer; min-height: 28px; }
.report-lightbox-body { overflow: auto; max-height: calc(100vh - 96px); background: var(--bg); padding: 8px; }
.report-lightbox-body img { display: block; max-width: calc(100vw - 60px); width: auto; height: auto; border: 0; border-radius: 0; cursor: zoom-in; }
.report-lightbox[data-zoom="native"] .report-lightbox-body img { max-width: none; cursor: zoom-out; }
.profile-walkthrough { display: flex; flex-direction: column; gap: 28px; }
.walkthrough-step { padding-top: 20px; border-top: 1px solid var(--rule); }
.walkthrough-step:first-of-type { padding-top: 0; border-top: 0; }
.walkthrough-step-num { display: inline-block; margin-bottom: 6px; padding: 2px 8px; font-size: 12px; font-weight: 600; color: var(--ink); background: var(--surface); border: 1px solid var(--rule); border-radius: 999px; }
.profile-walkthrough .walkthrough-step h2 { margin-top: 4px; }
.profile-walkthrough figure.media-block img { display: block; width: 100%; }`;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};

const VIDEO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ogg": "video/ogg",
  ".ogv": "video/ogg",
  ".mov": "video/quicktime",
};

const UNSAFE_SVG_PATTERNS: readonly { readonly re: RegExp; readonly label: string }[] = [
  { re: /<script\b/i, label: "<script>" },
  { re: /\bon[a-z]+\s*=/i, label: "inline event handler" },
  { re: /javascript:/i, label: "javascript: URL" },
  { re: /\blocalStorage\b/, label: "localStorage" },
  { re: /\bsessionStorage\b/, label: "sessionStorage" },
  { re: /\bcontentDocument\b/, label: "contentDocument" },
  { re: /<base\b/i, label: "<base>" },
];

export function computeFolioId(absFilePath: string): string {
  return createHash("sha256").update(absFilePath).digest("hex").slice(0, 12);
}

export function formatFolioUrl(folioId: string): string {
  return `${FOLIO_BASE_URL}${folioId}`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function defaultTimestampUtc(): string {
  return `${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function verifyImageHeader(buf: Buffer, mime: string, sourceLabel: string): void {
  const normalized = mime.toLowerCase();
  if (buf.length === 0) {
    throw new Error(`Image "${sourceLabel}" is empty`);
  }

  if (normalized === "image/png") {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const validSig = buf.length >= 24 && buf.subarray(0, 8).equals(pngSig);
    const validIhdr = validSig && buf.subarray(12, 16).toString("ascii") === "IHDR";
    const width = validIhdr ? buf.readUInt32BE(16) : 0;
    const height = validIhdr ? buf.readUInt32BE(20) : 0;
    if (!validIhdr || width === 0 || height === 0) {
      throw new Error(`Image "${sourceLabel}" failed PNG decode header check`);
    }
    return;
  }

  if (normalized === "image/jpeg" || normalized === "image/jpg") {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
      throw new Error(`Image "${sourceLabel}" failed JPEG decode header check`);
    }
    return;
  }

  if (normalized === "image/webp") {
    const isRiff = buf.length >= 16 && buf.subarray(0, 4).toString("ascii") === "RIFF";
    const isWebp = isRiff && buf.subarray(8, 12).toString("ascii") === "WEBP";
    if (!isWebp) {
      throw new Error(`Image "${sourceLabel}" failed WebP decode header check`);
    }
    return;
  }

  if (normalized === "image/gif") {
    const sig = buf.length >= 14 ? buf.subarray(0, 6).toString("ascii") : "";
    const width = buf.length >= 14 ? buf.readUInt16LE(6) : 0;
    const height = buf.length >= 14 ? buf.readUInt16LE(8) : 0;
    if ((sig !== "GIF87a" && sig !== "GIF89a") || width === 0 || height === 0) {
      throw new Error(`Image "${sourceLabel}" failed GIF decode header check`);
    }
    return;
  }

  if (normalized === "image/avif") {
    const box = buf.length >= 12 ? buf.subarray(4, 12).toString("ascii") : "";
    if (!box.startsWith("ftyp") || !/(avif|avis|mif1)/.test(box)) {
      throw new Error(`Image "${sourceLabel}" failed AVIF decode header check`);
    }
    return;
  }

  if (normalized === "image/svg+xml") {
    const svgText = buf.toString("utf8");
    if (!/<svg\b/i.test(svgText) || !/<\/svg>/i.test(svgText)) {
      throw new Error(`Image "${sourceLabel}" failed SVG decode header check`);
    }
    return;
  }

  throw new Error(`Unsupported image MIME type "${mime}" for "${sourceLabel}"`);
}

function sanitizeStem(filePath: string, fallback = "media"): string {
  const rawStem = basename(filePath, extname(filePath));
  const safe = rawStem
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return safe || fallback;
}

function resolveImageSource(src: string, state: RenderState): string {
  const trimmed = src.trim();
  if (trimmed.startsWith("data:")) {
    const match = trimmed.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match?.[1] || !match[2]) {
      throw new Error(`Invalid base64 image data URI: "${trimmed.slice(0, 64)}"`);
    }
    const mime = match[1].toLowerCase();
    const cleaned = match[2].replace(/\s+/g, "");
    const decoded = Buffer.from(cleaned, "base64");
    verifyImageHeader(decoded, mime, "data-uri");
    state.embeddedImages += 1;
    return `data:${mime};base64,${cleaned}`;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    throw new Error(
      `Remote image URL "${trimmed}" is not supported in Folio reports; provide a local file path or data:image/* URI`,
    );
  }

  const absPath = isAbsolute(trimmed) ? trimmed : resolve(state.specDir, trimmed);
  if (!existsSync(absPath)) {
    throw new Error(`Image file does not exist: ${absPath}`);
  }
  const ext = extname(absPath).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (!mime) {
    throw new Error(`Unsupported image file extension "${ext}" for ${absPath}`);
  }
  const buf = readFileSync(absPath);
  verifyImageHeader(buf, mime, absPath);

  if (state.imageMode === "auto" && buf.length > IMAGE_SIDECAR_THRESHOLD_BYTES) {
    const sha12 = createHash("sha256").update(buf).digest("hex").slice(0, 12);
    const fileName = `${sanitizeStem(absPath, "image")}-${sha12}${ext}`;
    const relPath = `media/${fileName}`;
    if (!state.sidecarImageByRelPath.has(relPath)) {
      state.sidecarImageByRelPath.add(relPath);
      state.sidecarImages.push({
        sourcePath: absPath,
        relPath,
        destPath: state.outDir ? resolve(state.outDir, "media", fileName) : relPath,
      });
    }
    return relPath;
  }

  state.embeddedImages += 1;
  return `data:${mime};base64,${buf.toString("base64")}`;
}

function resolveVideoSource(src: string, state: RenderState): string {
  const trimmed = src.trim();
  if (trimmed.startsWith("data:video/") || /^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const absPath = isAbsolute(trimmed) ? trimmed : resolve(state.specDir, trimmed);
  if (!existsSync(absPath)) {
    throw new Error(`Video file does not exist: ${absPath}`);
  }
  const ext = extname(absPath).toLowerCase();
  const mime = VIDEO_MIME_BY_EXT[ext];
  if (!mime) {
    throw new Error(`Unsupported video file extension "${ext}" for ${absPath}`);
  }
  const buf = readFileSync(absPath);
  if (buf.length === 0) {
    throw new Error(`Video file is empty: ${absPath}`);
  }
  if (state.videoMode === "inline") {
    return `data:${mime};base64,${buf.toString("base64")}`;
  }
  const sha12 = createHash("sha256").update(buf).digest("hex").slice(0, 12);
  const fileName = `${sanitizeStem(absPath, "video")}-${sha12}${ext}`;
  const relPath = `media/${fileName}`;
  if (!state.sidecarByRelPath.has(relPath)) {
    state.sidecarByRelPath.add(relPath);
    state.sidecarVideos.push({
      sourcePath: absPath,
      relPath,
      destPath: state.outDir ? resolve(state.outDir, "media", fileName) : relPath,
    });
  }
  return relPath;
}

function validateInlineSvg(svg: string): string {
  const trimmed = svg.trim();
  if (!/^<svg\b/i.test(trimmed) || !/<\/svg>$/i.test(trimmed)) {
    throw new Error("Inline card SVG must start with <svg> and end with </svg>");
  }
  for (const pat of UNSAFE_SVG_PATTERNS) {
    if (pat.re.test(trimmed)) {
      throw new Error(`Disallowed pattern in inline SVG: ${pat.label}`);
    }
  }
  return trimmed;
}

function resolveStylesheet(options: {
  readonly repoRoot: string;
  readonly strictPublic: boolean;
}): {
  readonly css: string;
  readonly source: "plugin:html-report-kit" | "builtin-fallback";
} {
  const ctx = resolveDesignContext({
    repoRoot: options.repoRoot,
    strictPublic: options.strictPublic,
  });
  const pluginCssPath = ctx.assetPaths["html-report-kit.stylesheet"];
  if (pluginCssPath && existsSync(pluginCssPath)) {
    return {
      css: readFileSync(pluginCssPath, "utf8"),
      source: "plugin:html-report-kit",
    };
  }
  return {
    css: BUILTIN_REPORT_KIT_CSS,
    source: "builtin-fallback",
  };
}

interface RenderState {
  readonly specDir: string;
  readonly outDir?: string;
  readonly imageMode: ReportImageMode;
  readonly videoMode: ReportVideoMode;
  readonly sidecarImages: SidecarImageEntry[];
  readonly sidecarImageByRelPath: Set<string>;
  readonly sidecarVideos: SidecarVideoEntry[];
  readonly sidecarByRelPath: Set<string>;
  embeddedImages: number;
  videoCount: number;
  compareCount: number;
}

function renderCallout(callout: CalloutObject): string {
  const toneClass = callout.tone === "accent" ? "" : ` tone-${callout.tone}`;
  const titleHtml = callout.title
    ? `<div class="callout-title">${escapeHtml(callout.title)}</div>`
    : "";
  return `<div class="callout${toneClass}">${titleHtml}<p>${escapeHtml(callout.text)}</p></div>`;
}

function renderStrip(items: readonly StripItem[]): string {
  const cells = items.map((item) => {
    const toneAttr = item.tone ? ` class="${item.tone}"` : "";
    return `<span>${escapeHtml(item.label)} <b${toneAttr}>${escapeHtml(String(item.value))}</b></span>`;
  });
  return `<div class="strip">${cells.join("")}</div>`;
}

function renderBars(rows: readonly BarRow[], explicitMax?: number): string {
  const peak =
    explicitMax ?? (rows.some((r) => r.value > 1) ? Math.max(...rows.map((r) => r.value), 1) : 1);
  const items = rows.map((row) => {
    const ratio = peak > 0 ? Math.max(0, Math.min(1, row.value / peak)) : 0;
    const barClass = row.before ? ' class="before"' : "";
    return `<div class="row"><span>${escapeHtml(row.label)}</span><i${barClass} style="--v:${ratio.toFixed(4)}"></i><b>${escapeHtml(row.display)}</b></div>`;
  });
  return `<div class="bars">${items.join("")}</div>`;
}

function matchesAudience(
  blockAudience: AudienceFilter,
  targetAudience: string | undefined,
): boolean {
  if (!targetAudience || !blockAudience) return true;
  if (typeof blockAudience === "string") {
    return blockAudience === targetAudience;
  }
  return blockAudience.includes(targetAudience);
}

function renderHeading(heading: string | undefined, level: 2 | 3): string {
  if (!heading) return "";
  return `<h${level}>${escapeHtml(heading)}</h${level}>`;
}

function renderInnerBlock(block: InnerBlock, state: RenderState, headingLevel: 2 | 3): string {
  switch (block.kind) {
    case "callout":
      return renderCallout({ title: block.title, text: block.text, tone: block.tone });
    case "strip":
      return renderStrip(block.items);
    case "text": {
      const ps = block.paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("\n");
      return `${renderHeading(block.heading, headingLevel)}${ps}`;
    }
    case "cards": {
      const cardsHtml = block.cards
        .map((card) => {
          const parts: string[] = [`<h3>${escapeHtml(card.title)}</h3>`];
          if (card.summary) {
            parts.push(`<p class="card-summary">${escapeHtml(card.summary)}</p>`);
          }
          if (card.svg) {
            parts.push(validateInlineSvg(card.svg));
          }
          if (card.bars) {
            parts.push(renderBars(card.bars, card.bars_max));
          }
          if (card.body) {
            parts.push(`<p class="card-body">${escapeHtml(card.body)}</p>`);
          }
          return `<div class="card">${parts.join("\n")}</div>`;
        })
        .join("\n");
      return `${renderHeading(block.heading, headingLevel)}<div class="grid">${cardsHtml}</div>`;
    }
    case "bars": {
      const barsHtml = renderBars(block.rows, block.max);
      return `${renderHeading(block.heading, headingLevel)}<div class="card">${barsHtml}</div>`;
    }
    case "table": {
      const normalizedCols = block.columns.map((c) =>
        typeof c === "string" ? { label: c, numeric: false } : c,
      );
      const headCells = normalizedCols
        .map((c) => `<th${c.numeric ? ' class="num"' : ""}>${escapeHtml(c.label)}</th>`)
        .join("");
      const bodyRows = block.rows
        .map((row) => {
          const cells = normalizedCols
            .map((col, idx) => {
              const cell = row[idx];
              const text = cell === undefined ? "" : String(cell);
              return `<td${col.numeric ? ' class="num"' : ""}>${escapeHtml(text)}</td>`;
            })
            .join("");
          return `<tr>${cells}</tr>`;
        })
        .join("\n");
      return `${renderHeading(block.heading, headingLevel)}<table><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table>`;
    }
    case "list": {
      const tag = block.ordered ? "ol" : "ul";
      const itemsHtml = block.items.map((item) => `<li>${escapeHtml(item)}</li>`).join("\n");
      return `${renderHeading(block.heading, headingLevel)}<${tag}>${itemsHtml}</${tag}>`;
    }
    case "image": {
      const imgSrc = resolveImageSource(block.src, state);
      const wAttr = block.width ? ` width="${block.width}"` : "";
      const hAttr = block.height ? ` height="${block.height}"` : "";
      const capHtml = block.caption ? `<figcaption>${escapeHtml(block.caption)}</figcaption>` : "";
      return `${renderHeading(block.heading, headingLevel)}<figure class="media-block"><img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(block.alt)}"${wAttr}${hAttr} />${capHtml}</figure>`;
    }
    case "compare": {
      state.compareCount += 1;
      const compareId = `report-compare-${state.compareCount}`;
      const beforeSrc = resolveImageSource(block.before.src, state);
      const afterSrc = resolveImageSource(block.after.src, state);
      const beforeLabel = block.before.label ?? "Before";
      const afterLabel = block.after.label ?? "After";
      const noteHtml = block.note ? `<p class="compare-note">${escapeHtml(block.note)}</p>` : "";
      return [
        renderHeading(block.heading, headingLevel),
        noteHtml,
        `<div class="compare-block" data-compare-id="${compareId}">`,
        `<div class="compare-bar">`,
        `<div class="compare-tabs" role="group" aria-label="Comparison view mode">`,
        `<button type="button" class="compare-tab" data-compare-mode="before" aria-pressed="false">Before</button>`,
        `<button type="button" class="compare-tab" data-compare-mode="after" aria-pressed="false">After</button>`,
        `<button type="button" class="compare-tab" data-compare-mode="side-by-side" aria-pressed="true">Side-by-Side</button>`,
        `</div>`,
        `<span class="compare-hint">Click image to zoom 1:1</span>`,
        `</div>`,
        `<div class="compare-grid" data-mode="side-by-side">`,
        `<figure class="compare-pane" data-role="before"><figcaption class="compare-label">${escapeHtml(beforeLabel)}</figcaption><img src="${escapeHtml(beforeSrc)}" alt="${escapeHtml(block.before.alt)}" data-zoomable="true" data-zoom-label="${escapeHtml(beforeLabel)}" /></figure>`,
        `<figure class="compare-pane" data-role="after"><figcaption class="compare-label">${escapeHtml(afterLabel)}</figcaption><img src="${escapeHtml(afterSrc)}" alt="${escapeHtml(block.after.alt)}" data-zoomable="true" data-zoom-label="${escapeHtml(afterLabel)}" /></figure>`,
        `</div>`,
        `</div>`,
      ].join("\n");
    }
    case "video": {
      state.videoCount += 1;
      const vidId = `report-video-${state.videoCount}`;
      const selId = `report-video-speed-${state.videoCount}`;
      const resolvedSrc = resolveVideoSource(block.src, state);
      let posterAttr = "";
      if (block.poster) {
        const posterSrc = resolveImageSource(block.poster, state);
        posterAttr = ` poster="${escapeHtml(posterSrc)}"`;
      }
      const wAttr = block.width ? ` width="${block.width}"` : "";
      const hAttr = block.height ? ` height="${block.height}"` : "";
      const capHtml = block.caption ? `<figcaption>${escapeHtml(block.caption)}</figcaption>` : "";
      return [
        renderHeading(block.heading, headingLevel),
        `<figure class="media-block">`,
        `<video id="${vidId}" controls playsinline preload="metadata" src="${escapeHtml(resolvedSrc)}"${posterAttr}${wAttr}${hAttr}></video>`,
        `<div class="video-controls">`,
        `<label for="${selId}">Speed</label>`,
        `<select id="${selId}" data-video-speed="${vidId}">`,
        `<option value="0.5">0.5x</option>`,
        `<option value="1" selected>1x</option>`,
        `<option value="1.5">1.5x</option>`,
        `<option value="2">2x</option>`,
        `</select>`,
        `</div>`,
        capHtml,
        `</figure>`,
      ].join("\n");
    }
    case "code":
      return `${renderHeading(block.heading, headingLevel)}<pre><code>${escapeHtml(block.code)}</code></pre>`;
    default: {
      const _exhaustive: never = block;
      return _exhaustive;
    }
  }
}

function renderSection(
  section: SectionBlock,
  state: RenderState,
  targetAudience: string | undefined,
): string | null {
  if (!matchesAudience(section.audience, targetAudience)) {
    return null;
  }
  if (section.kind === "details") {
    const visibleBlocks = section.blocks.filter((b) => matchesAudience(b.audience, targetAudience));
    if (visibleBlocks.length === 0) return null;
    const openAttr = section.open ? " open" : "";
    const inner = visibleBlocks.map((b) => renderInnerBlock(b, state, 3)).join("\n");
    return `<details${openAttr}><summary>${escapeHtml(section.summary)}</summary><div>${inner}</div></details>`;
  }
  return renderInnerBlock(section, state, 2);
}

const FOLIO_RESIZE_SCRIPT = `<script>
(function () {
  function sendHeight() {
    if (window.parent && window.parent !== window) {
      var h = document.documentElement.scrollHeight || (document.body ? document.body.scrollHeight : 0) || 0;
      window.parent.postMessage({ type: "folio:height", height: h }, "*");
    }
  }
  if (typeof ResizeObserver !== "undefined") {
    var ro = new ResizeObserver(sendHeight);
    ro.observe(document.documentElement);
  }
  window.addEventListener("load", sendHeight);
  window.addEventListener("resize", sendHeight);
  document.addEventListener("toggle", sendHeight, true);
  sendHeight();
})();
</script>`;

const VIDEO_SPEED_SCRIPT = `<script>
(function () {
  var selectors = document.querySelectorAll("select[data-video-speed]");
  for (var i = 0; i < selectors.length; i += 1) {
    (function (sel) {
      var targetId = sel.getAttribute("data-video-speed");
      var video = targetId ? document.getElementById(targetId) : null;
      if (!video) return;
      sel.addEventListener("change", function () {
        var rate = Number(sel.value);
        if (Number.isFinite(rate) && rate > 0) {
          video.playbackRate = rate;
        }
      });
    })(selectors[i]);
  }
})();
</script>`;

const COMPARE_LIGHTBOX_HTML = `<div class="report-lightbox" id="report-lightbox" role="dialog" aria-modal="true" aria-label="Image zoom preview" data-zoom="fit" hidden>
  <div class="report-lightbox-panel" id="report-lightbox-panel">
    <div class="report-lightbox-bar">
      <span class="report-lightbox-caption" id="report-lightbox-caption"></span>
      <button type="button" class="report-lightbox-btn" id="report-lightbox-zoom" aria-label="Toggle 1:1 native zoom">1:1 Native</button>
      <button type="button" class="report-lightbox-btn" id="report-lightbox-close" aria-label="Close zoom preview">Close</button>
    </div>
    <div class="report-lightbox-body" id="report-lightbox-body"></div>
  </div>
</div>`;

const COMPARE_LIGHTBOX_SCRIPT = `<script>
(function () {
  var blocks = document.querySelectorAll(".compare-block");
  for (var i = 0; i < blocks.length; i += 1) {
    (function (block) {
      var grid = block.querySelector(".compare-grid");
      var tabs = block.querySelectorAll(".compare-tab[data-compare-mode]");
      if (!grid || !tabs.length) return;
      for (var t = 0; t < tabs.length; t += 1) {
        (function (btn) {
          btn.addEventListener("click", function () {
            var mode = btn.getAttribute("data-compare-mode") || "side-by-side";
            grid.setAttribute("data-mode", mode);
            for (var k = 0; k < tabs.length; k += 1) {
              tabs[k].setAttribute("aria-pressed", tabs[k] === btn ? "true" : "false");
            }
          });
        })(tabs[t]);
      }
    })(blocks[i]);
  }

  var lb = document.getElementById("report-lightbox");
  var panel = document.getElementById("report-lightbox-panel");
  var body = document.getElementById("report-lightbox-body");
  var caption = document.getElementById("report-lightbox-caption");
  var zoomBtn = document.getElementById("report-lightbox-zoom");
  var closeBtn = document.getElementById("report-lightbox-close");
  if (!lb || !panel || !body || !caption || !zoomBtn || !closeBtn) return;

  function setZoomMode(mode) {
    lb.setAttribute("data-zoom", mode);
    zoomBtn.textContent = mode === "native" ? "Fit Width" : "1:1 Native";
  }

  function closeLightbox() {
    lb.hidden = true;
    body.textContent = "";
  }

  function openLightbox(img) {
    body.textContent = "";
    var clone = document.createElement("img");
    clone.src = img.src;
    clone.alt = img.alt || "";
    clone.addEventListener("click", function () {
      var next = lb.getAttribute("data-zoom") === "native" ? "fit" : "native";
      setZoomMode(next);
    });
    body.appendChild(clone);
    caption.textContent = img.getAttribute("data-zoom-label") || img.alt || "Preview";
    setZoomMode("fit");

    if (window.parent && window.parent !== window && window.innerHeight > 1100) {
      var rect = img.getBoundingClientRect();
      var topOffset = Math.max(16, Math.min(Math.round(rect.top + window.scrollY - 40), Math.max(16, document.documentElement.scrollHeight - 480)));
      lb.style.alignItems = "flex-start";
      panel.style.marginTop = topOffset + "px";
    } else {
      lb.style.alignItems = "center";
      panel.style.marginTop = "0px";
    }
    lb.hidden = false;
  }

  var zoomables = document.querySelectorAll("img[data-zoomable]");
  for (var z = 0; z < zoomables.length; z += 1) {
    (function (img) {
      img.addEventListener("click", function () { openLightbox(img); });
    })(zoomables[z]);
  }

  zoomBtn.addEventListener("click", function () {
    var next = lb.getAttribute("data-zoom") === "native" ? "fit" : "native";
    setZoomMode(next);
  });
  closeBtn.addEventListener("click", closeLightbox);
  lb.addEventListener("click", function (e) {
    if (e.target === lb) closeLightbox();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !lb.hidden) closeLightbox();
  });
})();
</script>`;

export function renderReportHtml(options: {
  readonly spec: ReportSpec;
  readonly specDir: string;
  readonly css: string;
  readonly audience?: string;
  readonly imageMode?: ReportImageMode;
  readonly videoMode?: ReportVideoMode;
  readonly outDir?: string;
}): {
  readonly html: string;
  readonly embeddedImages: number;
  readonly imageMode: ReportImageMode;
  readonly sidecarImages: readonly SidecarImageEntry[];
  readonly videoMode: ReportVideoMode;
  readonly sidecarVideos: readonly SidecarVideoEntry[];
} {
  const { spec, specDir, css, audience, outDir } = options;
  const imageMode: ReportImageMode = options.imageMode ?? "auto";
  const videoMode: ReportVideoMode = options.videoMode ?? "sidecar";
  const state: RenderState = {
    specDir,
    outDir,
    imageMode,
    videoMode,
    sidecarImages: [],
    sidecarImageByRelPath: new Set(),
    sidecarVideos: [],
    sidecarByRelPath: new Set(),
    embeddedImages: 0,
    videoCount: 0,
    compareCount: 0,
  };

  const timestamp = spec.timestamp ?? defaultTimestampUtc();
  const verdictHtml = spec.verdict
    ? `<span class="verdict">${escapeHtml(spec.verdict)}</span>`
    : "";

  const bodyParts: string[] = [];
  if (spec.callout) {
    const calloutObj: CalloutObject =
      typeof spec.callout === "string" ? { text: spec.callout, tone: "accent" } : spec.callout;
    if (matchesAudience(calloutObj.audience, audience)) {
      bodyParts.push(renderCallout(calloutObj));
    }
  }
  if (spec.strip) {
    if (Array.isArray(spec.strip)) {
      bodyParts.push(renderStrip(spec.strip));
    } else if (matchesAudience(spec.strip.audience, audience)) {
      bodyParts.push(renderStrip(spec.strip.items));
    }
  }
  const isWalkthrough = spec.profile === "walkthrough";
  let stepNum = 0;
  for (const section of spec.sections) {
    const rendered = renderSection(section, state, audience);
    if (rendered === null) continue;
    if (isWalkthrough) {
      stepNum += 1;
      bodyParts.push(
        `<section class="walkthrough-step"><span class="walkthrough-step-num">Step ${stepNum}</span>\n${rendered}\n</section>`,
      );
    } else {
      bodyParts.push(rendered);
    }
  }

  const mainClass = isWalkthrough ? "wrap profile-walkthrough" : "wrap";

  const scriptParts: string[] = [];
  if (state.videoCount > 0) scriptParts.push(VIDEO_SPEED_SCRIPT);
  if (state.compareCount > 0) scriptParts.push(COMPARE_LIGHTBOX_SCRIPT);
  scriptParts.push(FOLIO_RESIZE_SCRIPT);
  const scripts = scriptParts.join("\n");
  const lightboxHtml = state.compareCount > 0 ? `\n${COMPARE_LIGHTBOX_HTML}` : "";

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(spec.title)}</title>
<style>
${css.trim()}
${REPORT_BUILD_SUPPLEMENT_CSS}
</style>
</head>
<body>
<header class="bar">
  <h1>${escapeHtml(spec.title)}</h1>
  <time>${escapeHtml(timestamp)}</time>
  ${verdictHtml}
</header>
<main class="${mainClass}">
${bodyParts.join("\n")}
</main>${lightboxHtml}
${scripts}
</body>
</html>
`;

  return {
    html,
    embeddedImages: state.embeddedImages,
    imageMode: state.imageMode,
    sidecarImages: state.sidecarImages,
    videoMode: state.videoMode,
    sidecarVideos: state.sidecarVideos,
  };
}

export async function buildReport(options: {
  readonly specPath: string;
  readonly outPath: string;
  readonly cwd: string;
  readonly audience?: string;
  readonly imageMode?: ReportImageMode;
  readonly videoMode?: ReportVideoMode;
  readonly lintMode: "lint" | "skip";
  readonly strictPublic: boolean;
}): Promise<ReportBuildResult> {
  const absSpec = resolve(options.cwd, options.specPath);
  if (!existsSync(absSpec)) {
    throw new Error(`Report spec file does not exist: ${absSpec}`);
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(readFileSync(absSpec, "utf8"));
  } catch (err) {
    throw new Error(`Invalid JSON in report spec ${absSpec}: ${String(err)}`);
  }

  const parsed = ReportSpecSchema.safeParse(rawJson);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid report spec ${absSpec}: ${issues}`);
  }

  const absOut = resolve(options.cwd, options.outPath);
  const outDir = dirname(absOut);
  const specDir = dirname(absSpec);
  const stylesheet = resolveStylesheet({
    repoRoot: outDir,
    strictPublic: options.strictPublic,
  });

  const rendered = renderReportHtml({
    spec: parsed.data,
    specDir,
    css: stylesheet.css,
    audience: options.audience,
    imageMode: options.imageMode ?? "auto",
    videoMode: options.videoMode ?? "sidecar",
    outDir,
  });

  mkdirSync(outDir, { recursive: true });
  for (const image of rendered.sidecarImages) {
    mkdirSync(dirname(image.destPath), { recursive: true });
    copyFileSync(image.sourcePath, image.destPath);
  }
  for (const video of rendered.sidecarVideos) {
    mkdirSync(dirname(video.destPath), { recursive: true });
    copyFileSync(video.sourcePath, video.destPath);
  }
  writeFileSync(absOut, rendered.html, "utf8");

  const folioId = computeFolioId(absOut);
  const folioUrl = formatFolioUrl(folioId);
  const sidecarImageRelPaths = rendered.sidecarImages.map((img) => img.relPath);
  const sidecarRelPaths = rendered.sidecarVideos.map((v) => v.relPath);

  if (options.lintMode === "skip") {
    return {
      spec: absSpec,
      out: absOut,
      profile: parsed.data.profile,
      audience: options.audience ?? null,
      folio_id: folioId,
      folio_url: folioUrl,
      stylesheet_source: stylesheet.source,
      embedded_images: rendered.embeddedImages,
      image_mode: rendered.imageMode,
      sidecar_images: sidecarImageRelPaths,
      video_mode: rendered.videoMode,
      sidecar_videos: sidecarRelPaths,
      lint_ran: false,
      findings: [],
    };
  }

  const { lintReport } = await import("./lint-report.ts");
  const lintResult = await lintReport({
    file: absOut,
    cwd: options.cwd,
    strictPublic: options.strictPublic,
  });

  return {
    spec: absSpec,
    out: absOut,
    profile: parsed.data.profile,
    audience: options.audience ?? null,
    folio_id: folioId,
    folio_url: folioUrl,
    stylesheet_source: stylesheet.source,
    embedded_images: rendered.embeddedImages,
    image_mode: rendered.imageMode,
    sidecar_images: sidecarImageRelPaths,
    video_mode: rendered.videoMode,
    sidecar_videos: sidecarRelPaths,
    lint_ran: true,
    findings: lintResult.findings,
  };
}
