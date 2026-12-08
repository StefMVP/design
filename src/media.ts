import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { launchChromium } from "./browser.ts";
import { MediaManifestSchema } from "./schemas.ts";

export interface MediaCaptureOutput {
  readonly manifest: string;
  readonly out_dir: string;
  readonly files: readonly string[];
}

function resolveShotUrl(rawUrl: string, manifestDir: string): string {
  if (/^(https?|file):\/\//i.test(rawUrl)) {
    return rawUrl;
  }
  const abs = isAbsolute(rawUrl) ? rawUrl : resolve(manifestDir, rawUrl);
  if (!existsSync(abs)) {
    throw new Error(`Media shot target does not exist: ${abs}`);
  }
  return pathToFileURL(abs).href;
}

async function convertPngToWebp(pngPath: string, webpPath: string): Promise<void> {
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-y",
      "-loglevel",
      "error",
      "-i",
      pngPath,
      "-c:v",
      "libwebp",
      "-quality",
      "90",
      webpPath,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stderrText, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) {
    throw new Error(`ffmpeg WebP conversion failed (${exitCode}): ${stderrText.trim()}`);
  }
}

export async function runMediaCapture(options: {
  readonly manifestPath: string;
  readonly cwd: string;
}): Promise<MediaCaptureOutput> {
  const absManifest = resolve(options.cwd, options.manifestPath);
  if (!existsSync(absManifest)) {
    throw new Error(`Media manifest does not exist: ${absManifest}`);
  }

  const rawToml = Bun.TOML.parse(readFileSync(absManifest, "utf8"));
  const parsed = MediaManifestSchema.safeParse(rawToml);
  if (!parsed.success) {
    throw new Error(`Invalid media manifest ${absManifest}: ${parsed.error.message}`);
  }
  const manifest = parsed.data;
  const manifestDir = dirname(absManifest);
  const outDir = isAbsolute(manifest.out_dir)
    ? manifest.out_dir
    : resolve(manifestDir, manifest.out_dir);
  mkdirSync(outDir, { recursive: true });

  const files: string[] = [];
  const browser = await launchChromium();
  try {
    for (const shot of manifest.shots) {
      const targetUrl = resolveShotUrl(shot.url, manifestDir);
      for (const theme of shot.themes) {
        const ctx = await browser.newContext({
          viewport: { width: shot.width, height: shot.height },
          deviceScaleFactor: 2,
          colorScheme: theme,
        });
        const page = await ctx.newPage();
        await page.goto(targetUrl, { waitUntil: "networkidle" });
        if (shot.wait_ms > 0) {
          await page.waitForTimeout(shot.wait_ms);
        }

        const baseName = `${shot.name}-${theme}`;
        const pngPath = join(outDir, `${baseName}.png`);
        await page.screenshot({ path: pngPath, fullPage: shot.full_page });

        if (shot.formats.includes("png")) {
          files.push(pngPath);
        }
        if (shot.formats.includes("webp")) {
          const webpPath = join(outDir, `${baseName}.webp`);
          await convertPngToWebp(pngPath, webpPath);
          files.push(webpPath);
        }
        if (!shot.formats.includes("png")) {
          rmSync(pngPath, { force: true });
        }

        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }

  return {
    manifest: absManifest,
    out_dir: outDir,
    files,
  };
}
