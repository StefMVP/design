import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright-core";

function findCachedPlaywrightChromium(): string[] {
  const cacheDir = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cacheDir)) return [];
  const results: string[] = [];
  const dirs = readdirSync(cacheDir)
    .filter((d) => /^chromium-\d+/.test(d))
    .sort()
    .reverse();
  for (const d of dirs) {
    const linux64 = join(cacheDir, d, "chrome-linux64", "chrome");
    const linux = join(cacheDir, d, "chrome-linux", "chrome");
    if (existsSync(linux64)) results.push(linux64);
    if (existsSync(linux)) results.push(linux);
  }
  return results;
}

export function resolveChromiumExecutable(): string | undefined {
  const candidates: (string | undefined)[] = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    ...findCachedPlaywrightChromium(),
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export async function launchChromium(): Promise<Browser> {
  const { chromium } = await import("playwright-core");
  const executablePath = resolveChromiumExecutable();
  return chromium.launch({
    headless: true,
    executablePath,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
}
