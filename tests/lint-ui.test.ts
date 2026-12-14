import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { FindingSchema } from "../src/schemas.ts";

const BIN = resolve(import.meta.dir, "..", "bin", "design");

const UiJsonOutputSchema = z.object({
  target: z.string(),
  profile: z.string(),
  strict_public: z.boolean(),
  findings: z.array(FindingSchema),
});

async function runCli(
  args: readonly string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([BIN, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

let tmpDir = "";
let badHtml = "";
let cleanHtml = "";

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "design-ui-test-"));
  badHtml = join(tmpDir, "bad-ui.html");
  cleanHtml = join(tmpDir, "clean-ui.html");

  writeFileSync(
    badHtml,
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; font-family: sans-serif; background: #ffffff; color: #161614; }
  header {
    height: 150px;
    background-image: url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==");
  }
  .giant { font-size: 44px; }
  .eyebrow-txt { text-transform: uppercase; letter-spacing: 1.5px; font-size: 11px; }
  .low-contrast { color: #cccccc; background: #ffffff; font-size: 14px; }
  .kpi-row { display: flex; gap: 12px; width: 900px; }
  .kpi-card { width: 200px; height: 80px; border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px; }
  .actions { display: flex; gap: 8px; width: 420px; }
  .actions button:first-child { width: 320px; }
  .actions button:last-child { width: 60px; }
  .hues span:nth-child(1) { color: #dc2626; }
  .hues span:nth-child(2) { color: #16a34a; }
  .hues span:nth-child(3) { color: #2563eb; }
  .hues span:nth-child(4) { color: #9333ea; }
  .wide-overflow { width: 1900px; height: 10px; }
</style>
</head>
<body>
  <header>
    <div class="eyebrow-txt">SYSTEM OVERVIEW</div>
    <h1 class="giant">Huge Display Title</h1>
  </header>
  <main>
    <h2>Run 550e8400-e29b-41d4-a716-446655440000</h2>
    <p>Bars show latency against the weekly budget.</p>
    <p class="low-contrast">Weak contrast unreadable caption</p>
    <div class="middot-line">host1 · 12ms · ok · region-a</div>
    <div class="pipe-line">host1 | 12ms | ok | region-a</div>
    <div class="kpi-row">
      <div class="kpi-card">Errors 12</div>
      <div class="kpi-card">Warnings 4</div>
      <div class="kpi-card">Files 98</div>
      <div class="kpi-card">Latency 14ms</div>
    </div>
    <div class="ui-kpi-value">42.5</div>
    <div class="actions">
      <button type="button">Approve All Changes Now</button>
      <button type="button">No</button>
    </div>
    <article class="card">
      <span class="badge">A</span>
      <span class="badge">B</span>
      <span class="badge">C</span>
      <span class="badge">D</span>
    </article>
    <div class="hues">
      <span>Red</span><span>Green</span><span>Blue</span><span>Purple</span>
    </div>
    <img src="nonexistent-image.png" alt="missing" width="40" height="40" />
    <div class="wide-overflow"></div>
  </main>
  <script>console.error("intentional console failure");</script>
</body>
</html>`,
    "utf8",
  );

  writeFileSync(
    cleanHtml,
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #f8f7f3; color: #161614; font-size: 14px; }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 16px 24px; }
  header { display: flex; align-items: center; justify-content: space-between; height: 56px; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 20px; font-weight: 600; }
  .strip { display: flex; gap: 16px; padding: 10px 0; color: #3d3b36; font-variant-numeric: tabular-nums; }
  .ui-kpi-value { font-variant-numeric: tabular-nums; font-weight: 600; color: #161614; }
  .actions { display: flex; gap: 8px; margin-top: 12px; }
  .actions button { width: 120px; padding: 6px 12px; border: 1px solid #1d4ed8; background: #1d4ed8; color: #ffffff; border-radius: 6px; }
  .actions button.sec { background: #ffffff; color: #161614; border-color: #9ca3af; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>Build Check Status</h1>
      <span class="ui-kpi-value">0 errors</span>
    </header>
    <main>
      <div class="strip">
        <span>Files: 42</span>
        <span>Scan: 6ms</span>
      </div>
      <div class="actions">
        <button type="button">Approve</button>
        <button type="button" class="sec">Dismiss</button>
      </div>
    </main>
  </div>
</body>
</html>`,
    "utf8",
  );
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("design lint ui (real Chromium)", () => {
  test("prove-failure-first: known-bad UI fails with all expected lint_v2 + WCAG rules", async () => {
    const res = await runCli(
      ["lint", "ui", badHtml, "--profile", "dev-utility", "--json", "--strict-public"],
      tmpDir,
    );
    expect(res.code).toBe(1);
    const parsed = UiJsonOutputSchema.parse(JSON.parse(res.stdout));
    const rules = new Set(parsed.findings.map((f) => f.rule));

    const expectedRules = [
      "utility/header-height-cap",
      "utility/max-font-size",
      "utility/no-kpi-card-row",
      "utility/no-decorative-photo",
      "layout/sibling-button-ratio",
      "eyebrow",
      "raw-id",
      "color-budget",
      "badge-density",
      "broken-image",
      "overflow-x",
      "tabular-nums",
      "console-error",
      "wcag/text-contrast",
    ];
    for (const rule of expectedRules) {
      expect(rules.has(rule)).toBe(true);
    }
    for (const removed of [
      "copy/no-caption-slop",
      "middot-dump",
      "pipe-dump",
      "parenthetical-title",
    ]) {
      expect(rules.has(removed)).toBe(false);
    }
  }, 20000);

  test("clean UI passes with zero findings", async () => {
    const res = await runCli(
      ["lint", "ui", cleanHtml, "--profile", "dev-utility", "--json", "--strict-public"],
      tmpDir,
    );
    expect(res.code).toBe(0);
    const parsed = UiJsonOutputSchema.parse(JSON.parse(res.stdout));
    expect(parsed.findings).toEqual([]);
  }, 20000);

  test("below-the-fold lazy images are not flagged as broken-image while visible broken images fail", async () => {
    const lazyHtml = join(tmpDir, "lazy-ui.html");
    writeFileSync(
      lazyHtml,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 52px; padding: 12px 24px; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  .spacer { height: 2400px; }
</style>
</head>
<body>
  <header><h1>Feed</h1></header>
  <main>
    <div class="spacer"></div>
    <img src="https://127.0.0.1:1/never-fetched-below-fold.png" loading="lazy" alt="deferred" width="200" height="120" />
  </main>
</body>
</html>`,
      "utf8",
    );
    const res = await runCli(
      ["lint", "ui", lazyHtml, "--profile", "dev-utility", "--json", "--strict-public"],
      tmpDir,
    );
    expect(res.code).toBe(0);
    const parsed = UiJsonOutputSchema.parse(JSON.parse(res.stdout));
    expect(parsed.findings).toEqual([]);
  }, 20000);

  test("static source directory check catches structural TSX/CSS faults and passes clean source", async () => {
    const badSrc = join(tmpDir, "bad-src");
    const cleanSrc = join(tmpDir, "clean-src");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(badSrc, { recursive: true });
    mkdirSync(cleanSrc, { recursive: true });

    writeFileSync(
      join(badSrc, "App.tsx"),
      `export function App() {
  const meta = parts.join(" · ");
  return (
    <main>
      <div className="eyebrow">SECTION</div>
      <div>a · b · c · d</div>
      <div>a | b | c | d</div>
      <p>This panel shows recent builds for your review.</p>
      <Panel title="Metrics (calculated from last 24h)" />
      <span>550e8400-e29b-41d4-a716-446655440000</span>
    </main>
  );
}
`,
      "utf8",
    );
    writeFileSync(
      join(badSrc, "styles.css"),
      `.kicker { text-transform: uppercase; letter-spacing: 0.08em; }\n`,
      "utf8",
    );
    writeFileSync(
      join(cleanSrc, "App.tsx"),
      `export function App() {
  return <main><h1>Checks</h1><p>Zero blocking errors.</p></main>;
}
`,
      "utf8",
    );
    writeFileSync(join(cleanSrc, "styles.css"), `main { color: #161614; }\n`, "utf8");

    const badRes = await runCli(
      ["lint", "ui", badSrc, "--profile", "dev-utility", "--json", "--strict-public"],
      tmpDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = UiJsonOutputSchema.parse(JSON.parse(badRes.stdout));
    const rules = new Set(badParsed.findings.map((f) => f.rule));
    for (const r of ["eyebrow", "raw-id"]) {
      expect(rules.has(r)).toBe(true);
    }
    for (const removed of [
      "middot-dump",
      "pipe-dump",
      "copy/no-caption-slop",
      "parenthetical-title",
    ]) {
      expect(rules.has(removed)).toBe(false);
    }

    const cleanRes = await runCli(
      ["lint", "ui", cleanSrc, "--profile", "dev-utility", "--json", "--strict-public"],
      tmpDir,
    );
    expect(cleanRes.code).toBe(0);
    const cleanParsed = UiJsonOutputSchema.parse(JSON.parse(cleanRes.stdout));
    expect(cleanParsed.findings).toEqual([]);
  }, 10000);

  test("catches wrapped multi-row toolbar and padded tiny header logo, passes single-row and crisp logo", async () => {
    const badChromeHtml = join(tmpDir, "bad-chrome.html");
    const goodChromeHtml = join(tmpDir, "good-chrome.html");

    writeFileSync(
      badChromeHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 14px; }
  header { height: 52px; display: flex; align-items: center; padding: 0 16px; border-bottom: 1px solid #d4d0c5; }
  .brand-logo svg { height: 24px; width: 60px; display: block; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; padding: 8px 16px; width: 320px; }
  .toolbar > div { width: 220px; height: 28px; }
</style></head>
<body>
  <header>
    <a class="brand-logo" href="#">
      <svg viewBox="0 0 100 100"><rect x="10" y="42" width="80" height="16" fill="#161614" /></svg>
    </a>
  </header>
  <main>
    <div class="toolbar">
      <div>Primary Filters</div>
      <div>Overflow Filters</div>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    writeFileSync(
      goodChromeHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 14px; }
  header { height: 52px; display: flex; align-items: center; padding: 0 16px; border-bottom: 1px solid #d4d0c5; }
  .brand-logo svg { height: 24px; width: 100px; display: block; }
  .toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 16px; }
  .toolbar > div { height: 28px; display: flex; align-items: center; }
</style></head>
<body>
  <header>
    <a class="brand-logo" href="#">
      <svg viewBox="0 0 100 24"><rect x="2" y="2" width="96" height="20" fill="#161614" /></svg>
    </a>
  </header>
  <main>
    <div class="toolbar">
      <div>Primary Filters</div>
      <div>Scope</div>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const badRes = await runCli(
      ["lint", "ui", badChromeHtml, "--profile", "dev-utility", "--json", "--strict-public"],
      tmpDir,
    );
    expect(badRes.code).toBe(1);
    const badRules = new Set(
      UiJsonOutputSchema.parse(JSON.parse(badRes.stdout)).findings.map((f) => f.rule),
    );
    expect(badRules.has("layout/no-toolbar-wrap")).toBe(true);
    expect(badRules.has("layout/logo-min-ink-height")).toBe(true);

    const goodRes = await runCli(
      ["lint", "ui", goodChromeHtml, "--profile", "dev-utility", "--json", "--strict-public"],
      tmpDir,
    );
    expect(goodRes.code).toBe(0);
    expect(UiJsonOutputSchema.parse(JSON.parse(goodRes.stdout)).findings).toEqual([]);
  }, 20000);

  test("responsive default checks both desktop and mobile automatically and catches desktop-only overflow", async () => {
    const desktopOnlyHtml = join(tmpDir, "desktop-only.html");
    writeFileSync(
      desktopOnlyHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 14px; }
  header { padding: 12px 16px; border-bottom: 1px solid #d4d0c5; display: flex; flex-wrap: wrap; gap: 16px; }
  header a { color: #161614; text-decoration: none; width: 120px; }
  .fixed-table { width: 960px; padding: 16px; }
</style></head>
<body>
  <header>
    <a href="#">Overview</a><a href="#">Alerts</a><a href="#">Reports</a>
    <a href="#">Scorecard</a><a href="#">Labor</a><a href="#">Video</a>
  </header>
  <main><div class="fixed-table">Wide unstacked desktop table</div></main>
</body>
</html>`,
      "utf8",
    );

    const res = await runCli(
      ["lint", "ui", desktopOnlyHtml, "--profile", "dev-utility", "--json", "--strict-public"],
      tmpDir,
    );
    expect(res.code).toBe(1);
    const json = JSON.parse(res.stdout) as {
      viewports: string[];
      findings: { rule: string; message: string }[];
    };
    expect(json.viewports).toEqual(["desktop:1440x900", "mobile:390x844"]);
    const rules = new Set(json.findings.map((f) => f.rule));
    expect(rules.has("overflow-x")).toBe(true);
    expect(rules.has("mobile/header-height-cap")).toBe(true);
  }, 20000);

  test("page/http-error fails on HTTP 404 response and rendered framework 404 pages", async () => {
    const framework404Html = join(tmpDir, "framework-404.html");
    writeFileSync(
      framework404Html,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>404: This page could not be found</title><style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #fff; color: #161614; display: grid; place-items: center; min-height: 100vh; }
  .box { display: flex; align-items: center; gap: 16px; }
  h1 { margin: 0; font-size: 24px; border-right: 1px solid #d4d0c5; padding-right: 16px; }
  p { margin: 0; font-size: 14px; }
</style></head>
<body>
  <div class="box">
    <h1>404</h1>
    <p>This page could not be found.</p>
  </div>
</body>
</html>`,
      "utf8",
    );

    const staticRes = await runCli(
      ["lint", "ui", framework404Html, "--profile", "dev-utility", "--json", "--strict-public"],
      tmpDir,
    );
    expect(staticRes.code).toBe(1);
    const staticRules = new Set(
      UiJsonOutputSchema.parse(JSON.parse(staticRes.stdout)).findings.map((f) => f.rule),
    );
    expect(staticRules.has("page/http-error")).toBe(true);

    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          `<!doctype html><html lang="en"><head><meta charset="utf-8" /></head><body><main><h1>Missing</h1><p>No route matched.</p></main></body></html>`,
          { status: 404, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    try {
      const httpRes = await runCli(
        [
          "lint",
          "ui",
          `http://127.0.0.1:${server.port}/missing`,
          "--profile",
          "dev-utility",
          "--json",
          "--strict-public",
        ],
        tmpDir,
      );
      expect(httpRes.code).toBe(1);
      const httpRules = new Set(
        UiJsonOutputSchema.parse(JSON.parse(httpRes.stdout)).findings.map((f) => f.rule),
      );
      expect(httpRules.has("page/http-error")).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 20000);

  test("layout/no-sibling-overlap flags colliding toolbar controls and passes clean toolbar with input clear icon", async () => {
    const collidingToolbarHtml = join(tmpDir, "colliding-toolbar.html");
    const cleanToolbarHtml = join(tmpDir, "clean-toolbar.html");

    writeFileSync(
      collidingToolbarHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 14px; }
  .filter-bar { display: flex; align-items: center; padding: 8px 16px; height: 48px; border-bottom: 1px solid #d4d0c5; }
  .tab-group { display: flex; width: 140px; }
  .tab-group button { height: 32px; padding: 0 12px; border: 1px solid #cbd5e1; background: #fff; color: #161614; }
  .period-group { display: flex; margin-left: -24px; }
  .period-group button { height: 32px; padding: 0 12px; border: 1px solid #cbd5e1; background: #f8fafc; color: #161614; }
</style></head>
<body>
  <main>
    <div class="filter-bar" role="toolbar">
      <div class="tab-group" role="tablist">
        <button type="button">Units</button>
        <button type="button">Revenue</button>
      </div>
      <div class="period-group" role="group">
        <button type="button">&lt; Wk 49</button>
        <button type="button">Custom</button>
      </div>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    writeFileSync(
      cleanToolbarHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 14px; }
  .filter-bar { display: flex; align-items: center; gap: 12px; padding: 8px 16px; height: 48px; border-bottom: 1px solid #d4d0c5; }
  .tab-group, .period-group { display: flex; gap: 6px; }
  .filter-bar button { height: 32px; padding: 0 12px; border: 1px solid #cbd5e1; background: #fff; color: #161614; }
  .search-wrap { position: relative; display: inline-flex; align-items: center; }
  .search-wrap input { height: 32px; width: 180px; padding: 0 28px 0 10px; border: 1px solid #cbd5e1; color: #161614; background: #fff; }
  .search-wrap button.clear-btn { position: absolute; right: 4px; width: 24px; height: 24px; padding: 0; border: 0; background: transparent; color: #161614; }
</style></head>
<body>
  <main>
    <div class="filter-bar" role="toolbar">
      <div class="tab-group" role="tablist">
        <button type="button">Units</button>
        <button type="button">Revenue</button>
      </div>
      <div class="period-group" role="group">
        <button type="button">&lt; Wk 49</button>
        <button type="button">Custom</button>
      </div>
      <div class="search-wrap">
        <input type="text" placeholder="Filter" />
        <button type="button" class="clear-btn" aria-label="Clear">x</button>
      </div>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const badRes = await runCli(
      [
        "lint",
        "ui",
        collidingToolbarHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(badRes.code).toBe(1);
    const badRules = new Set(
      UiJsonOutputSchema.parse(JSON.parse(badRes.stdout)).findings.map((f) => f.rule),
    );
    expect(badRules.has("layout/no-sibling-overlap")).toBe(true);

    const goodRes = await runCli(
      [
        "lint",
        "ui",
        cleanToolbarHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(goodRes.code).toBe(0);
    expect(UiJsonOutputSchema.parse(JSON.parse(goodRes.stdout)).findings).toEqual([]);
  }, 20000);

  test("mobile/sheet-navbar-slice flags sliced navbar and right-aligned sheet action bar, passes full-screen and below-navbar sheets", async () => {
    const buildSheetHtml = (
      sheetTopPx: number,
      actionAlign: "flex-start" | "flex-end",
    ): string => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 14px; }
  header { position: fixed; top: 0; left: 0; right: 0; height: 52px; display: flex; align-items: center; padding: 0 16px; border-bottom: 1px solid #d4d0c5; background: #fff; }
  header h1 { margin: 0; font-size: 18px; }
  .sheet { position: fixed; top: ${sheetTopPx}px; left: 0; right: 0; bottom: 0; background: #fff; border-top: 1px solid #d4d0c5; }
  .sheet-head { height: 48px; display: flex; align-items: center; padding: 0 16px; border-bottom: 1px solid #d4d0c5; font-weight: 600; }
  .sheet-actions { display: flex; justify-content: ${actionAlign}; gap: 8px; padding: 8px 16px; border-bottom: 1px solid #d4d0c5; }
  .sheet-actions button { height: 32px; padding: 0 12px; border: 1px solid #cbd5e1; background: #fff; color: #161614; }
  .sheet-body { padding: 16px; }
</style></head>
<body>
  <header><h1>Workspace</h1></header>
  <div role="dialog" data-slot="sheet-content" class="sheet">
    <div class="sheet-head">Details</div>
    <div class="sheet-actions border-b">
      <button type="button">Edit</button>
      <button type="button">Share</button>
    </div>
    <div class="sheet-body">Sheet content</div>
  </div>
</body>
</html>`;

    const slicedHtml = join(tmpDir, "sheet-sliced.html");
    const rightAlignedActionsHtml = join(tmpDir, "sheet-right-actions.html");
    const fullScreenHtml = join(tmpDir, "sheet-fullscreen.html");
    const belowNavHtml = join(tmpDir, "sheet-below-nav.html");

    writeFileSync(slicedHtml, buildSheetHtml(24, "flex-start"), "utf8");
    writeFileSync(rightAlignedActionsHtml, buildSheetHtml(0, "flex-end"), "utf8");
    writeFileSync(fullScreenHtml, buildSheetHtml(0, "flex-start"), "utf8");
    writeFileSync(belowNavHtml, buildSheetHtml(56, "flex-start"), "utf8");

    const slicedRes = await runCli(
      [
        "lint",
        "ui",
        slicedHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "mobile",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(slicedRes.code).toBe(1);
    const slicedRules = new Set(
      UiJsonOutputSchema.parse(JSON.parse(slicedRes.stdout)).findings.map((f) => f.rule),
    );
    expect(slicedRules.has("mobile/sheet-navbar-slice")).toBe(true);

    const rightRes = await runCli(
      [
        "lint",
        "ui",
        rightAlignedActionsHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "mobile",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(rightRes.code).toBe(1);
    const rightRules = new Set(
      UiJsonOutputSchema.parse(JSON.parse(rightRes.stdout)).findings.map((f) => f.rule),
    );
    expect(rightRules.has("mobile/sheet-navbar-slice")).toBe(true);

    const fullRes = await runCli(
      [
        "lint",
        "ui",
        fullScreenHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "mobile",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(fullRes.code).toBe(0);
    expect(UiJsonOutputSchema.parse(JSON.parse(fullRes.stdout)).findings).toEqual([]);

    const belowRes = await runCli(
      [
        "lint",
        "ui",
        belowNavHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "mobile",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(belowRes.code).toBe(0);
    expect(UiJsonOutputSchema.parse(JSON.parse(belowRes.stdout)).findings).toEqual([]);
  }, 25000);
});
