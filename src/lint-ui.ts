import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { selectProfile } from "./context.ts";
import { resolveDesignContext, resolveRouteOverrides, runLintPlugins } from "./plugins.ts";
import { type ResolvedBudget, resolveBudget, VIEWPORT_DIMENSIONS } from "./profiles.ts";
import type { DomSnapshot, Finding, PluginOutcome, ViewportPreset } from "./schemas.ts";
import { runStaticDirChecks, type ThemeMode } from "./ui-rules.ts";
import { runDomLint, runDomLintViewports, type ViewportSpec } from "./ui-snapshot.ts";

export { runDomLint, runDomLintViewports, type ViewportSpec };

type LintTarget =
  | {
      readonly kind: "url";
      readonly url: string;
      readonly repoRoot: string;
      readonly display: string;
    }
  | {
      readonly kind: "html-file";
      readonly filePath: string;
      readonly url: string;
      readonly repoRoot: string;
    }
  | {
      readonly kind: "source-dir";
      readonly dirPath: string;
      readonly htmlPath: string | null;
      readonly repoRoot: string;
    };

export interface UiLintResult {
  readonly target: string;
  readonly profile: string;
  readonly viewports: readonly string[];
  readonly themes: readonly ThemeMode[];
  readonly strict_public: boolean;
  readonly snapshot: DomSnapshot | null;
  readonly findings: readonly Finding[];
  readonly plugins: readonly PluginOutcome[];
}

function classifyTarget(target: string, cwd: string): LintTarget {
  if (/^https?:\/\//i.test(target) || /^file:\/\//i.test(target)) {
    return { kind: "url", url: target, repoRoot: cwd, display: target };
  }
  const abs = resolve(cwd, target);
  if (!existsSync(abs)) {
    throw new Error(`Target does not exist: ${abs}`);
  }
  const st = statSync(abs);
  if (st.isDirectory()) {
    const idx = join(abs, "index.html");
    const distIdx = join(abs, "dist", "index.html");
    const htmlPath = existsSync(idx) ? idx : existsSync(distIdx) ? distIdx : null;
    return { kind: "source-dir", dirPath: abs, htmlPath, repoRoot: abs };
  }
  const fileDir = dirname(abs);
  const repoRoot =
    existsSync(join(fileDir, ".design")) || !existsSync(join(cwd, ".design")) ? fileDir : cwd;
  return {
    kind: "html-file",
    filePath: abs,
    url: pathToFileURL(abs).href,
    repoRoot,
  };
}

function resolveViewports(
  explicitViewports: readonly ViewportPreset[] | undefined,
  vw: number | undefined,
  vh: number | undefined,
  budget: ResolvedBudget,
): ViewportSpec[] {
  if (explicitViewports && explicitViewports.length > 0) {
    return explicitViewports.map((label) => ({ label, ...VIEWPORT_DIMENSIONS[label] }));
  }
  if (vw !== undefined || vh !== undefined) {
    const width = vw ?? 1440;
    const height = vh ?? 900;
    const label =
      width <= 480
        ? "mobile"
        : height <= 450 && width <= 900
          ? "mobile-landscape"
          : width <= 900
            ? "tablet"
            : width <= 1120
              ? "tablet-landscape"
              : width <= 1360
                ? "laptop"
                : "desktop";
    return [{ label, width, height }];
  }
  return budget.viewports.map((label) => ({ label, ...VIEWPORT_DIMENSIONS[label] }));
}

export async function lintUi(options: {
  readonly target: string;
  readonly cwd: string;
  readonly profile?: string;
  readonly storageState?: string;
  readonly viewports?: readonly ViewportPreset[];
  readonly themes?: readonly ThemeMode[];
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
  readonly strictPublic: boolean;
}): Promise<UiLintResult> {
  const resolvedThemes: readonly ThemeMode[] =
    options.themes && options.themes.length > 0 ? options.themes : ["light"];
  const classified = classifyTarget(options.target, options.cwd);
  const ctx = resolveDesignContext({
    repoRoot: classified.repoRoot,
    strictPublic: options.strictPublic,
  });
  const targetUrl =
    classified.kind === "url"
      ? classified.url
      : classified.kind === "html-file"
        ? classified.url
        : classified.htmlPath
          ? pathToFileURL(classified.htmlPath).href
          : pathToFileURL(classified.dirPath).href;
  const overrides = resolveRouteOverrides(targetUrl, ctx.projectConfig);
  const selected = selectProfile(ctx, options.profile ?? overrides.profile, "ui");
  const budget = resolveBudget(selected.profile);
  const resolvedViewports = resolveViewports(
    options.viewports,
    options.viewportWidth,
    options.viewportHeight,
    budget,
  );

  const findings: Finding[] = [];
  let snapshot: DomSnapshot | null = null;
  let files: string[] = [];

  switch (classified.kind) {
    case "url": {
      const dom = await runDomLintViewports({
        url: classified.url,
        fileLabel: classified.display,
        profileId: selected.profile.id,
        budget,
        viewports: resolvedViewports,
        themes: resolvedThemes,
        storageState: options.storageState ? resolve(options.cwd, options.storageState) : undefined,
      });
      snapshot = dom.snapshot;
      findings.push(...dom.findings);
      files = [classified.display];
      break;
    }
    case "html-file": {
      const dom = await runDomLintViewports({
        url: classified.url,
        fileLabel: classified.filePath,
        profileId: selected.profile.id,
        budget,
        viewports: resolvedViewports,
        themes: resolvedThemes,
      });
      snapshot = dom.snapshot;
      findings.push(...dom.findings);
      files = [classified.filePath];
      break;
    }
    case "source-dir": {
      findings.push(...runStaticDirChecks(classified.dirPath));
      files = [classified.dirPath];
      if (classified.htmlPath) {
        const dom = await runDomLintViewports({
          url: pathToFileURL(classified.htmlPath).href,
          fileLabel: classified.htmlPath,
          profileId: selected.profile.id,
          budget,
          viewports: resolvedViewports,
          themes: resolvedThemes,
        });
        snapshot = dom.snapshot;
        findings.push(...dom.findings);
        files.push(classified.htmlPath);
      }
      break;
    }
    default: {
      const _exhaustive: never = classified;
      return _exhaustive;
    }
  }

  const pluginRun = await runLintPlugins({
    context: ctx,
    hook: "ui",
    files,
    domSnapshot: snapshot,
  });
  findings.push(...pluginRun.findings);

  const filteredFindings =
    overrides.ignoreRules.size > 0
      ? findings.filter((f) => !overrides.ignoreRules.has(f.rule))
      : findings;

  return {
    target: options.target,
    profile: selected.profile.id,
    viewports: resolvedViewports.map((v) => `${v.label}:${v.width}x${v.height}`),
    themes: resolvedThemes,
    strict_public: ctx.strictPublic,
    snapshot,
    findings: filteredFindings,
    plugins: pluginRun.outcomes,
  };
}
