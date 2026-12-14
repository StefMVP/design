import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { selectProfile } from "./context.ts";
import { runDomLint } from "./lint-ui.ts";
import { resolveDesignContext, runLintPlugins } from "./plugins.ts";
import { resolveBudget } from "./profiles.ts";
import type { DomSnapshot, Finding, PluginOutcome } from "./schemas.ts";

export interface ReportLintResult {
  readonly file: string;
  readonly profile: string;
  readonly strict_public: boolean;
  readonly snapshot: DomSnapshot;
  readonly findings: readonly Finding[];
  readonly plugins: readonly PluginOutcome[];
}

const FOLIO_CSP_PATTERNS: readonly { readonly re: RegExp; readonly label: string }[] = [
  { re: /\blocalStorage\b/, label: "localStorage" },
  { re: /\bsessionStorage\b/, label: "sessionStorage" },
  { re: /\bcontentDocument\b/, label: "contentDocument" },
  { re: /<base\b/i, label: "<base> tag" },
];

const REQUIRED_SPEEDS = ["0.5", "1", "1.5", "2"] as const;

export function isAllowedReportImageSrc(rawSrc: string): boolean {
  const src = rawSrc.trim();
  if (/^data:image\//i.test(src)) return true;
  const normalized = src.startsWith("./") ? src.slice(2) : src;
  if (!normalized.startsWith("media/")) return false;
  if (normalized.includes("..") || normalized.includes("\\")) return false;
  return normalized.length > "media/".length;
}

function checkFolioCspStatic(html: string, filePath: string): Finding[] {
  const findings: Finding[] = [];
  const lines = html.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    for (const pat of FOLIO_CSP_PATTERNS) {
      if (pat.re.test(line)) {
        findings.push({
          severity: "error",
          rule: "report/folio-csp",
          file: filePath,
          line: i + 1,
          message: `Folio sandbox-breaking pattern detected: ${pat.label}`,
          fix_hint:
            "Remove localStorage, sessionStorage, contentDocument, and <base> so the report works under Folio CSP sandbox",
        });
      }
    }
  }
  return findings;
}

function hasAllRequiredSpeeds(options: readonly string[]): boolean {
  const normalized = options.map((o) => o.replace(/[x×\s]/gi, ""));
  return REQUIRED_SPEEDS.every((req) =>
    normalized.some((val) => {
      const n = Number(val);
      return !Number.isNaN(n) && Math.abs(n - Number(req)) < 0.01;
    }),
  );
}

export async function lintReport(options: {
  readonly file: string;
  readonly cwd: string;
  readonly strictPublic: boolean;
}): Promise<ReportLintResult> {
  const absPath = resolve(options.cwd, options.file);
  if (!existsSync(absPath)) {
    throw new Error(`Report file does not exist: ${absPath}`);
  }

  const repoRoot = dirname(absPath);
  const ctx = resolveDesignContext({
    repoRoot,
    strictPublic: options.strictPublic,
  });
  const selected = selectProfile(ctx, "technical-report", "report");
  const budget = resolveBudget(selected.profile);

  const html = readFileSync(absPath, "utf8");
  const findings: Finding[] = [];

  // 1. Folio CSP static checks
  findings.push(...checkFolioCspStatic(html, absPath));

  // 2. Single-browser DOM pass with technical-report profile (wide desktop 1440x900)
  const dom = await runDomLint({
    url: pathToFileURL(absPath).href,
    fileLabel: absPath,
    profileId: selected.profile.id,
    budget,
    viewportWidth: 1440,
    viewportHeight: 900,
  });
  findings.push(...dom.findings);

  // 3. Embedded data-URI or relative media/... sidecar image check
  for (const img of dom.snapshot.images) {
    if (!isAllowedReportImageSrc(img.src)) {
      findings.push({
        severity: "error",
        rule: "report/img-data-uri",
        file: absPath,
        line: 0,
        message: `report <img> must use an embedded data:image/* URI or relative media/... sidecar path (got "${img.src.slice(0, 80)}")`,
        fix_hint:
          "Embed small report images as data:image/* URIs or emit large images as relative media/... sidecars via design report build",
      });
    }
  }

  // 4. Video controls + playback speed selector + iOS-safe playback checks
  for (let idx = 0; idx < dom.snapshot.videos.length; idx += 1) {
    const v = dom.snapshot.videos[idx];
    if (!v) continue;
    if (v.src.trim().toLowerCase().startsWith("data:video/")) {
      findings.push({
        severity: "error",
        rule: "report/video-no-data-uri",
        file: absPath,
        line: 0,
        message: `<video> #${idx + 1} uses a base64 data:video/* URI, which fails to play on iOS Safari`,
        fix_hint:
          "Use a sidecar video file under media/ (the default in design report build) instead of embedding base64 data:video/* URIs",
      });
    }
    if (!v.playsinline) {
      findings.push({
        severity: "error",
        rule: "report/video-playsinline",
        file: absPath,
        line: 0,
        message: `<video> #${idx + 1} is missing the playsinline attribute`,
        fix_hint: "Add playsinline attribute to every <video> element for inline iOS playback",
      });
    }
    if (!v.controls) {
      findings.push({
        severity: "error",
        rule: "report/video-controls",
        file: absPath,
        line: 0,
        message: `<video> #${idx + 1} is missing the native controls attribute`,
        fix_hint: "Add controls attribute to every <video> element",
      });
    }
    if (!v.hasSpeedSelector || !hasAllRequiredSpeeds(v.speedOptions)) {
      findings.push({
        severity: "error",
        rule: "report/video-speed-control",
        file: absPath,
        line: 0,
        message: `<video> #${idx + 1} is missing a playback speed selector with 0.5x, 1x, 1.5x, and 2x options`,
        fix_hint:
          "Add a visible speed <select> with 0.5x, 1x, 1.5x, and 2x options wired to video.playbackRate",
      });
    }
  }

  // 5. Fan DomSnapshot to active Plugin API v1 lint plugins
  const pluginRun = await runLintPlugins({
    context: ctx,
    hook: "report",
    files: [absPath],
    domSnapshot: dom.snapshot,
  });
  findings.push(...pluginRun.findings);

  return {
    file: absPath,
    profile: selected.profile.id,
    strict_public: ctx.strictPublic,
    snapshot: dom.snapshot,
    findings,
    plugins: pluginRun.outcomes,
  };
}
