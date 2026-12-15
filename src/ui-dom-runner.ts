import { launchChromium } from "./browser.ts";
import type { ResolvedBudget } from "./profiles.ts";
import { type DomSnapshot, DomSnapshotSchema, type Finding } from "./schemas.ts";
import { collectViewportFindings, RawBrowserEvalSchema, type ThemeMode } from "./ui-rules.ts";
import { buildBrowserEvalConfig, evaluateDomInPage, type ViewportSpec } from "./ui-snapshot.ts";

export async function runDomLintViewports(options: {
  readonly url: string;
  readonly fileLabel: string;
  readonly profileId: string;
  readonly budget: ResolvedBudget;
  readonly viewports: readonly ViewportSpec[];
  readonly themes?: readonly ThemeMode[];
  readonly storageState?: string;
}): Promise<{ readonly snapshot: DomSnapshot; readonly findings: readonly Finding[] }> {
  const { url, fileLabel, profileId, budget, viewports, storageState } = options;
  const themes: readonly ThemeMode[] =
    options.themes && options.themes.length > 0 ? options.themes : ["light"];
  const browser = await launchChromium();
  let primarySnapshot: DomSnapshot | null = null;
  const allFindings: Finding[] = [];
  const seenKeys = new Set<string>();

  try {
    let abortOnHttpError = false;
    for (const theme of themes) {
      if (abortOnHttpError) break;
      for (const vp of viewports) {
        const consoleErrors: string[] = [];
        const networkErrors: string[] = [];
        const ctx = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 2,
          colorScheme: theme,
          ...(storageState ? { storageState } : {}),
        });
        const page = await ctx.newPage();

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
          navResponse = await page.goto(url, { waitUntil: "networkidle", timeout: 15000 });
        } catch {
          navResponse = await page.goto(url, { waitUntil: "load", timeout: 25000 });
          await page.waitForTimeout(800);
        }

        if (theme === "dark" || themes.length > 1) {
          await page.emulateMedia({ colorScheme: theme });
          await page.evaluate((mode) => {
            document.documentElement.classList.toggle("dark", mode === "dark");
            document.documentElement.setAttribute("data-theme", mode);
          }, theme);
        }
        await page.waitForTimeout(200);
        const navStatus = navResponse?.status() ?? null;

        const evalCfg = buildBrowserEvalConfig(budget, vp);
        const rawEval: unknown = await page.evaluate(evaluateDomInPage, evalCfg);
        const pageHtml = await page.content();
        const parsedEval = RawBrowserEvalSchema.parse(rawEval);
        const snapshot = DomSnapshotSchema.parse({
          url,
          profile: profileId,
          html: pageHtml,
          viewport: { width: vp.width, height: vp.height },
          metrics: parsedEval.metrics,
          headers: parsedEval.headers,
          images: parsedEval.images,
          videos: parsedEval.videos,
          consoleErrors,
          networkErrors,
        });
        if (!primarySnapshot) {
          primarySnapshot = snapshot;
        }

        const showThemeTag = theme === "dark" || themes.length > 1;
        const themeSuffix = showThemeTag ? ` ${theme}` : "";
        const viewportTag =
          viewports.length > 1
            ? `[${vp.label} ${vp.width}x${vp.height}${themeSuffix}] `
            : showThemeTag
              ? `[${theme}] `
              : "";
        const { hasHttpError } = collectViewportFindings({
          url,
          fileLabel,
          viewportTag,
          navStatus,
          consoleErrors,
          networkErrors,
          parsedEval,
          theme,
          seenKeys,
          allFindings,
        });

        await ctx.close();
        if (hasHttpError) {
          abortOnHttpError = true;
          break;
        }
      }
    }

    if (!primarySnapshot) {
      throw new Error("No viewports were evaluated");
    }
    return { snapshot: primarySnapshot, findings: allFindings };
  } finally {
    await browser.close();
  }
}

export async function runDomLint(options: {
  readonly url: string;
  readonly fileLabel: string;
  readonly profileId: string;
  readonly budget: ResolvedBudget;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly themes?: readonly ThemeMode[];
  readonly storageState?: string;
}): Promise<{ readonly snapshot: DomSnapshot; readonly findings: readonly Finding[] }> {
  return runDomLintViewports({
    url: options.url,
    fileLabel: options.fileLabel,
    profileId: options.profileId,
    budget: options.budget,
    themes: options.themes,
    storageState: options.storageState,
    viewports: [
      {
        label:
          options.viewportWidth <= 480
            ? "mobile"
            : options.viewportHeight <= 450 && options.viewportWidth <= 900
              ? "mobile-landscape"
              : options.viewportWidth <= 900
                ? "tablet"
                : options.viewportWidth <= 1120
                  ? "tablet-landscape"
                  : options.viewportWidth <= 1360
                    ? "laptop"
                    : "desktop",
        width: options.viewportWidth,
        height: options.viewportHeight,
      },
    ],
  });
}
