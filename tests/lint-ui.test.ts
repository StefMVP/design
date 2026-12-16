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
  nav a { display: inline-flex; align-items: center; gap: 6px; min-height: 44px; margin-left: 16px; color: #161614; }
  .nav-icon { height: 16px; width: 16px; }
  .toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 16px; }
  .toolbar > div { height: 28px; display: flex; align-items: center; }
</style></head>
<body>
  <header>
    <a class="brand-logo" href="#">
      <svg viewBox="0 0 100 24"><rect x="2" y="2" width="96" height="20" fill="#161614" /></svg>
    </a>
    <nav aria-label="Main">
      <a href="#reviews"><svg class="nav-icon" viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" fill="#161614" /></svg>Reviews</a>
    </nav>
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

  test("layout/no-table-cell-control-wrap catches 2-digit row control wrapping, passes single-line and intentional flex-col cells", async () => {
    const wrappedTableHtml = join(tmpDir, "table-cell-wrap-bad.html");
    const singleLineTableHtml = join(tmpDir, "table-cell-wrap-good.html");
    const verticalStackTableHtml = join(tmpDir, "table-cell-flexcol-good.html");

    const buildRowHtml = (num: number): string => `<tr>
      <td class="idx-cell">
        <span class="idx-cluster">
          <button type="button" class="grip" aria-label="Move row ${num}">::</button>
          <span class="rownum">${num}</span>
          <button type="button" class="ico" aria-label="Photos row ${num}">P</button>
          <button type="button" class="ico" aria-label="Video row ${num}">V</button>
          <button type="button" class="fill">Fill</button>
        </span>
      </td>
      <td>Silver RAV4</td>
      <td>08:10</td>
    </tr>`;
    const rowsMarkup = [1, 2, 9, 10, 12, 100].map(buildRowHtml).join("\n");

    writeFileSync(
      wrappedTableHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 13px; }
  table { width: 640px; table-layout: fixed; border-collapse: collapse; }
  col.c-idx { width: 92px; }
  th, td { border: 1px solid #cbd5e1; padding: 4px; text-align: center; }
  .idx-cluster { display: inline-flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 4px; }
  .grip { width: 16px; height: 22px; padding: 0; border: 0; background: transparent; color: #4b5563; }
  .ico { width: 22px; height: 22px; padding: 0; border: 0; background: transparent; color: #161614; }
  .fill { height: 20px; padding: 0 5px; font-size: 10px; border: 1px solid #2f3c96; background: #e9edff; color: #2f3c96; }
</style></head>
<body>
  <main>
    <table>
      <colgroup><col class="c-idx" /><col /><col /></colgroup>
      <thead><tr><th>#</th><th>Vehicle</th><th>Arrive</th></tr></thead>
      <tbody>${rowsMarkup}</tbody>
    </table>
  </main>
</body>
</html>`,
      "utf8",
    );

    writeFileSync(
      singleLineTableHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 13px; }
  table { width: 640px; table-layout: fixed; border-collapse: collapse; }
  col.c-idx { width: 112px; }
  th, td { border: 1px solid #cbd5e1; padding: 4px 2px; text-align: center; }
  .idx-cluster { display: inline-flex; flex-wrap: nowrap; white-space: nowrap; align-items: center; justify-content: center; gap: 2px; }
  .rownum { font-size: 11px; font-variant-numeric: tabular-nums; }
  .grip { width: 12px; height: 20px; padding: 0; border: 0; background: transparent; color: #4b5563; }
  .ico { width: 18px; height: 20px; padding: 0; border: 0; background: transparent; color: #161614; }
  .fill { height: 20px; padding: 0 4px; font-size: 10px; border: 1px solid #2f3c96; background: #e9edff; color: #2f3c96; }
</style></head>
<body>
  <main>
    <table>
      <colgroup><col class="c-idx" /><col /><col /></colgroup>
      <thead><tr><th>#</th><th>Vehicle</th><th>Arrive</th></tr></thead>
      <tbody>${rowsMarkup}</tbody>
    </table>
  </main>
</body>
</html>`,
      "utf8",
    );

    writeFileSync(
      verticalStackTableHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 13px; }
  table { width: 500px; border-collapse: collapse; }
  th, td { border: 1px solid #cbd5e1; padding: 6px; }
  .stack { display: flex; flex-direction: column; gap: 4px; align-items: flex-start; }
  .stack button { height: 24px; padding: 0 8px; border: 1px solid #cbd5e1; background: #fff; color: #161614; }
</style></head>
<body>
  <main>
    <table>
      <thead><tr><th>Item</th><th>Stacked Actions</th></tr></thead>
      <tbody>
        <tr><td>Store 101</td><td><div class="stack"><button type="button">Primary</button><button type="button">Secondary</button></div></td></tr>
      </tbody>
    </table>
  </main>
</body>
</html>`,
      "utf8",
    );

    const badRes = await runCli(
      [
        "lint",
        "ui",
        wrappedTableHtml,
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
    const badParsed = UiJsonOutputSchema.parse(JSON.parse(badRes.stdout));
    const wrapFinding = badParsed.findings.find(
      (f) => f.rule === "layout/no-table-cell-control-wrap",
    );
    expect(wrapFinding).toBeDefined();
    expect(wrapFinding?.message).toContain("table col #1");

    const goodRes = await runCli(
      [
        "lint",
        "ui",
        singleLineTableHtml,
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

    const stackRes = await runCli(
      [
        "lint",
        "ui",
        verticalStackTableHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(stackRes.code).toBe(0);
    expect(UiJsonOutputSchema.parse(JSON.parse(stackRes.stdout)).findings).toEqual([]);
  }, 25000);

  test("layout/no-placeholder-clip catches clipped short time hints and passes compact unclipped hints", async () => {
    const clippedHtml = join(tmpDir, "placeholder-clip-bad.html");
    const cleanPhHtml = join(tmpDir, "placeholder-clip-good.html");

    writeFileSync(
      clippedHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 14px; }
  input { width: 48px; height: 32px; padding: 0 4px; font-size: 12px; border: 1px solid #9ca3af; color: #161614; background: #fff; }
</style></head>
<body><main><input type="text" placeholder="Enter 09:44" aria-label="Leave bay time" /></main></body>
</html>`,
      "utf8",
    );

    writeFileSync(
      cleanPhHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 14px; }
  input { width: 64px; height: 32px; padding: 0 4px; font-size: 12px; border: 1px solid #9ca3af; color: #161614; background: #fff; }
</style></head>
<body><main><input type="text" placeholder="↵ 09:44" aria-label="Leave bay time" /></main></body>
</html>`,
      "utf8",
    );

    const badRes = await runCli(
      [
        "lint",
        "ui",
        clippedHtml,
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
    expect(badRules.has("layout/no-placeholder-clip")).toBe(true);

    const goodRes = await runCli(
      [
        "lint",
        "ui",
        cleanPhHtml,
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

  test("layout/table-action-alignment catches horizontal Delete jitter from variable-width Edit vs Unlock & Edit", async () => {
    const jitterHtml = join(tmpDir, "table-action-jitter-bad.html");
    const alignedHtml = join(tmpDir, "table-action-jitter-good.html");

    const buildTable = (fixedPrimaryCss: string): string => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 13px; }
  table { width: 720px; border-collapse: collapse; }
  th, td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; }
  .acts { display: flex; align-items: center; gap: 6px; }
  .acts button { height: 28px; padding: 0 10px; border: 1px solid #9ca3af; background: #fff; color: #161614; font-size: 12px; }
  .acts button.primary { ${fixedPrimaryCss} }
</style></head>
<body>
  <main>
    <table>
      <thead><tr><th>Store</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>
        <tr><td>Store 101</td><td>Draft</td><td><div class="acts"><button type="button" class="primary">Edit</button><button type="button">Delete</button></div></td></tr>
        <tr><td>Store 102</td><td>Sent</td><td><div class="acts"><button type="button" class="primary">Unlock &amp; Edit</button><button type="button">Delete</button></div></td></tr>
        <tr><td>Store 103</td><td>Draft</td><td><div class="acts"><button type="button" class="primary">Edit</button><button type="button">Delete</button></div></td></tr>
        <tr><td>Store 104</td><td>Sent</td><td><div class="acts"><button type="button" class="primary">Unlock &amp; Edit</button><button type="button">Delete</button></div></td></tr>
      </tbody>
    </table>
  </main>
</body>
</html>`;

    writeFileSync(jitterHtml, buildTable(""), "utf8");
    writeFileSync(alignedHtml, buildTable("width: 116px;"), "utf8");

    const badRes = await runCli(
      [
        "lint",
        "ui",
        jitterHtml,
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
    const badParsed = UiJsonOutputSchema.parse(JSON.parse(badRes.stdout));
    const jitterFinding = badParsed.findings.find(
      (f) => f.rule === "layout/table-action-alignment",
    );
    expect(jitterFinding).toBeDefined();
    expect(jitterFinding?.message).toContain('"Delete"');

    const goodRes = await runCli(
      [
        "lint",
        "ui",
        alignedHtml,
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

  test("layout/no-sibling-overlap catches in-flow CSS Grid non-interactive badge colliding with metadata siblings", async () => {
    const collidingGridHtml = join(tmpDir, "grid-pill-overlap-bad.html");
    const fixedGridHtml = join(tmpDir, "grid-pill-overlap-good.html");

    writeFileSync(
      collidingGridHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 13px; }
  .meta-row { width: 900px; display: grid; grid-template-columns: 260px 260px 260px; align-items: center; gap: 12px; }
  .pill { display: inline-block; width: 420px; padding: 4px 10px; border: 1px solid #d97706; background: #fef3c7; color: #161614; border-radius: 999px; white-space: nowrap; }
</style></head>
<body>
  <main>
    <div class="meta-row">
      <div>Review: Mon, Oct 12 · Bay 1</div>
      <span class="pill">Reopened · Please verify white sedan arrival time and bay exit</span>
      <div>Started 10:15 AM · Saved</div>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    writeFileSync(
      fixedGridHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #fff; color: #161614; font-size: 13px; }
  .meta-row { width: 900px; display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 12px; }
  .pill { display: block; min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; padding: 4px 10px; border: 1px solid #d97706; background: #fef3c7; color: #161614; border-radius: 999px; white-space: nowrap; }
</style></head>
<body>
  <main>
    <div class="meta-row">
      <div>Review: Mon, Oct 12 · Bay 1</div>
      <span class="pill">Reopened · Please verify white sedan arrival time and bay exit</span>
      <div>Started 10:15 AM · Saved</div>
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
        collidingGridHtml,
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
        fixedGridHtml,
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

  test("--theme both catches dark-mode-only WCAG contrast regression while passing light-only and fixed dark mode", async () => {
    const darkBrokenHtml = join(tmpDir, "dark-contrast-bad.html");
    const darkFixedHtml = join(tmpDir, "dark-contrast-good.html");

    const buildThemePage = (darkMetricColor: string): string => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  .metric { color: #1f2430; font-weight: 600; }
  html.dark body { background: #0b1524; color: #e2e8f0; }
  html.dark .metric { color: ${darkMetricColor}; }
</style></head>
<body>
  <main>
    <h1>Camera Review Status</h1>
    <p class="metric">Model score 100%*</p>
  </main>
</body>
</html>`;

    writeFileSync(darkBrokenHtml, buildThemePage("#1f2430"), "utf8");
    writeFileSync(darkFixedHtml, buildThemePage("#e2e8f0"), "utf8");

    const lightOnlyRes = await runCli(
      [
        "lint",
        "ui",
        darkBrokenHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop",
        "--theme",
        "light",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(lightOnlyRes.code).toBe(0);

    const bothBadRes = await runCli(
      [
        "lint",
        "ui",
        darkBrokenHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop",
        "--theme",
        "both",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(bothBadRes.code).toBe(1);
    const badParsed = UiJsonOutputSchema.parse(JSON.parse(bothBadRes.stdout));
    const darkContrast = badParsed.findings.find(
      (f) => f.rule === "wcag/text-contrast" && f.message.includes("dark"),
    );
    expect(darkContrast).toBeDefined();

    const bothGoodRes = await runCli(
      [
        "lint",
        "ui",
        darkFixedHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop",
        "--theme",
        "both",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(bothGoodRes.code).toBe(0);
    expect(UiJsonOutputSchema.parse(JSON.parse(bothGoodRes.stdout)).findings).toEqual([]);
  }, 25000);

  test("layout/hit-target-matches-visual catches email cell arrows, rowspan strips, hover cells, and inline-wrapping buttons across desktop and mobile with zero false positives", async () => {
    const badHtml = join(tmpDir, "hit-target-bad.html");
    const goodHtml = join(tmpDir, "hit-target-good.html");

    writeFileSync(
      badHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  table { border-collapse: collapse; width: 340px; margin-bottom: 16px; }
  td { border: 1px solid #d7dee8; vertical-align: middle; }
  .content { padding: 14px 12px; background: #ffffff; }
  .rc { width: 44px; padding: 16px 12px; background: #f2f4f8; text-align: center; }
  .stats-strip { width: 40px; background: #f2f4f8; text-align: center; }
  .row-link-cell { padding: 12px 14px; background: #ffffff; }
  .row-link-cell:hover { background: #eaeff6; }
  a { color: #0f2245; text-decoration: none; }
  .a-nd { display: inline; text-decoration: none; }
  .m-arr { display: inline-block; width: 38px; height: 38px; line-height: 38px; text-align: center; background: #f2f4f8; border-radius: 6px; color: #0f2245; }
</style></head>
<body>
  <main>
    <table>
      <tbody>
        <tr>
          <td class="content">Bay 1 · Oil Change Review<br />Completed 10:14 AM</td>
          <td class="rc"><a href="https://example.com/r1">→</a></td>
        </tr>
        <tr>
          <td class="content">Bay 2 · Tire Rotation Review<br />Completed 10:28 AM</td>
          <td class="rc"><a href="https://example.com/r2">→</a></td>
        </tr>
      </tbody>
    </table>

    <table>
      <tbody>
        <tr>
          <td class="content">Store 101</td>
          <td class="stats-strip" rowspan="2"><a href="https://example.com/stats">→</a></td>
        </tr>
        <tr>
          <td class="content">District Avg</td>
        </tr>
      </tbody>
    </table>

    <table>
      <tbody>
        <tr>
          <td class="row-link-cell"><a href="https://example.com/store-101">Store 101</a></td>
          <td class="content">$4,410</td>
        </tr>
      </tbody>
    </table>

    <div>
      <a class="a-nd" href="https://example.com/mobile-row"><span class="m-arr">→</span></a>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    writeFileSync(
      goodHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  table { border-collapse: collapse; width: 340px; margin-bottom: 16px; }
  td { border: 1px solid #d7dee8; vertical-align: middle; }
  .content { padding: 14px 12px; background: #ffffff; }
  .rc { width: 44px; padding: 0; background: #f2f4f8; text-align: center; height: 1px; }
  .rc a { display: flex; align-items: center; justify-content: center; width: 100%; height: 100%; min-height: 48px; color: #0f2245; text-decoration: none; }
  .stats-strip { width: 40px; padding: 0; background: #f2f4f8; text-align: center; height: 1px; }
  .stats-strip a { display: flex; align-items: center; justify-content: center; width: 100%; height: 100%; color: #0f2245; text-decoration: none; }
  .row-link-cell { padding: 0; background: #ffffff; }
  .row-link-cell:hover { background: #eaeff6; }
  .row-link-cell a { display: block; width: 100%; padding: 12px 14px; color: #0f2245; text-decoration: none; }
  .a-nd { display: inline-block; width: 38px; height: 38px; text-decoration: none; }
  .m-arr { display: block; width: 38px; height: 38px; line-height: 38px; text-align: center; background: #f2f4f8; border-radius: 6px; color: #0f2245; }
  .zebra tr:nth-child(even) td { background: #f8fafc; }
  .zebra td { padding: 12px 14px; }
  .zebra a { color: #0f2245; text-decoration: underline; }
  .footer-bar { margin-top: 12px; padding: 12px 16px; background: #f1f5f9; }
  .footer-bar a { color: #0f2245; text-decoration: none; }
</style></head>
<body>
  <main>
    <table>
      <tbody>
        <tr>
          <td class="content">Bay 1 · Oil Change Review<br />Completed 10:14 AM</td>
          <td class="rc"><a href="https://example.com/r1">→</a></td>
        </tr>
        <tr>
          <td class="content">Bay 2 · Tire Rotation Review<br />Completed 10:28 AM</td>
          <td class="rc"><a href="https://example.com/r2">→</a></td>
        </tr>
      </tbody>
    </table>

    <table>
      <tbody>
        <tr>
          <td class="content">Store 101</td>
          <td class="stats-strip" rowspan="2"><a href="https://example.com/stats">→</a></td>
        </tr>
        <tr>
          <td class="content">District Avg</td>
        </tr>
      </tbody>
    </table>

    <table>
      <tbody>
        <tr>
          <td class="row-link-cell"><a href="https://example.com/store-101">Store 101</a></td>
          <td class="content">$4,410</td>
        </tr>
      </tbody>
    </table>

    <div>
      <a class="a-nd" href="https://example.com/mobile-row"><span class="m-arr">→</span></a>
    </div>

    <table class="zebra">
      <tbody>
        <tr>
          <td><a href="https://example.com/s1">Store 101</a></td>
          <td>$4,410</td>
        </tr>
        <tr>
          <td><a href="https://example.com/s2">Store 102</a></td>
          <td>$3,980</td>
        </tr>
      </tbody>
    </table>

    <div class="footer-bar">
      <a href="mailto:support@example.com">support@example.com</a>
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
        badHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop,mobile",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = UiJsonOutputSchema.parse(JSON.parse(badRes.stdout));
    const hitFindings = badParsed.findings.filter(
      (f) => f.rule === "layout/hit-target-matches-visual",
    );
    const desktopHits = hitFindings.filter((f) => f.message.startsWith("[desktop "));
    const mobileHits = hitFindings.filter((f) => f.message.startsWith("[mobile "));
    // 4 distinct violation groups on desktop and 4 on mobile (the 2 .rc rows group into 1 with "(2 instances)")
    expect(desktopHits.length).toBe(4);
    expect(mobileHits.length).toBe(4);
    expect(
      desktopHits.some((f) => f.message.includes("<td.rc>") && f.message.includes("2 instances")),
    ).toBe(true);
    expect(desktopHits.some((f) => f.message.includes("<td.stats-strip>"))).toBe(true);
    expect(desktopHits.some((f) => f.message.includes("<td.row-link-cell>"))).toBe(true);
    expect(
      desktopHits.some((f) => f.message.includes("<a.a-nd>") && f.message.includes("<span.m-arr>")),
    ).toBe(true);

    const goodRes = await runCli(
      [
        "lint",
        "ui",
        goodHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop,mobile",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(goodRes.code).toBe(0);
    const goodParsed = UiJsonOutputSchema.parse(JSON.parse(goodRes.stdout));
    expect(
      goodParsed.findings.filter((f) => f.rule === "layout/hit-target-matches-visual"),
    ).toEqual([]);
  }, 25000);

  test("layout/no-curved-tab-underline catches bottom-underlined tabs inheriting border-radius and passes flat tabs", async () => {
    const curvedTabHtml = join(tmpDir, "curved-tab-bad.html");
    const flatTabHtml = join(tmpDir, "curved-tab-good.html");

    const buildTabPage = (radiusCss: string): string => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  .tabrow { display: flex; gap: 4px; background: #e7eaf2; padding: 0 8px; }
  .tab { appearance: none; background: transparent; border: none; border-bottom: 3px solid transparent; padding: 10px 14px; font-size: 14px; color: #1f2430; cursor: pointer; ${radiusCss} }
  .tab[aria-selected="true"] { border-bottom-color: #0f2245; color: #0f2245; font-weight: 600; }
</style></head>
<body>
  <main>
    <div class="tabrow" role="tablist" aria-label="Dashboard sections">
      <button type="button" role="tab" aria-selected="true" class="tab">Doug Score</button>
      <button type="button" role="tab" aria-selected="false" class="tab">Store Rank</button>
      <button type="button" role="tab" aria-selected="false" class="tab">Live Stats</button>
    </div>
  </main>
</body>
</html>`;

    writeFileSync(curvedTabHtml, buildTabPage("border-radius: 6px;"), "utf8");
    writeFileSync(flatTabHtml, buildTabPage("border-radius: 0;"), "utf8");

    const badRes = await runCli(
      [
        "lint",
        "ui",
        curvedTabHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop,mobile",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = UiJsonOutputSchema.parse(JSON.parse(badRes.stdout));
    const tabFindings = badParsed.findings.filter(
      (f) => f.rule === "layout/no-curved-tab-underline",
    );
    expect(tabFindings.length).toBe(2);
    expect(tabFindings.some((f) => f.message.startsWith("[desktop "))).toBe(true);
    expect(tabFindings.some((f) => f.message.startsWith("[mobile "))).toBe(true);

    const goodRes = await runCli(
      [
        "lint",
        "ui",
        flatTabHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop,mobile",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(goodRes.code).toBe(0);
    expect(UiJsonOutputSchema.parse(JSON.parse(goodRes.stdout)).findings).toEqual([]);
  }, 25000);

  test("layout/hit-target-matches-visual ignores inherited cursor: pointer from clickable rows/cards while catching own cursor: pointer containers", async () => {
    const inheritedCleanHtml = join(tmpDir, "hit-target-inherited-cursor-clean.html");
    const ownCursorBadHtml = join(tmpDir, "hit-target-own-cursor-bad.html");

    writeFileSync(
      inheritedCleanHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  table { border-collapse: collapse; width: 340px; margin-bottom: 16px; }
  td { border: 1px solid #d7dee8; padding: 12px; background: #ffffff; }
  .pill { display: inline-flex; align-items: center; padding: 6px 12px; border: 1px solid #94a3b8; border-radius: 6px; background: #ffffff; color: #161614; font-size: 13px; cursor: pointer; }
  .card { width: 320px; border: 1px solid #d7dee8; border-radius: 8px; padding: 12px; background: #ffffff; }
  .card h3 { margin: 0 0 8px; font-size: 15px; }
</style></head>
<body>
  <main>
    <table>
      <tbody>
        <tr style="cursor: pointer">
          <td><button type="button" class="pill">Show Report</button></td>
          <td>Store 202</td>
        </tr>
      </tbody>
    </table>

    <div class="card" style="cursor: pointer">
      <h3>Card title</h3>
      <div style="padding: 12px">
        <button type="button" class="pill">View</button>
      </div>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    writeFileSync(
      ownCursorBadHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  table { border-collapse: collapse; width: 340px; margin-bottom: 16px; }
  td { border: 1px solid #d7dee8; background: #ffffff; }
  a { color: #0f2245; text-decoration: none; }
</style></head>
<body>
  <main>
    <table>
      <tbody>
        <tr>
          <td class="click-cell" style="cursor: pointer; padding: 12px"><a href="/r">→</a></td>
          <td style="padding: 12px">Score</td>
        </tr>
      </tbody>
    </table>

    <div class="click-box" style="cursor: pointer; padding: 12px; width: 220px;">
      <div><a href="/r">Open</a></div>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const cleanRes = await runCli(
      [
        "lint",
        "ui",
        inheritedCleanHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop,mobile",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(cleanRes.code).toBe(0);
    const cleanParsed = UiJsonOutputSchema.parse(JSON.parse(cleanRes.stdout));
    expect(
      cleanParsed.findings.filter((f) => f.rule === "layout/hit-target-matches-visual"),
    ).toEqual([]);

    const badRes = await runCli(
      [
        "lint",
        "ui",
        ownCursorBadHtml,
        "--profile",
        "dev-utility",
        "--viewports",
        "desktop,mobile",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = UiJsonOutputSchema.parse(JSON.parse(badRes.stdout));
    const hits = badParsed.findings.filter((f) => f.rule === "layout/hit-target-matches-visual");
    const desktopHits = hits.filter((f) => f.message.startsWith("[desktop "));
    const mobileHits = hits.filter((f) => f.message.startsWith("[mobile "));
    expect(desktopHits.length).toBe(2);
    expect(mobileHits.length).toBe(2);
    expect(desktopHits.some((f) => f.message.includes("<td.click-cell>"))).toBe(true);
    expect(desktopHits.some((f) => f.message.includes("<div.click-box>"))).toBe(true);
  }, 25000);

  test("layout/child-squeezed-below-declared catches squeezed icon buttons, clipped pills/headers, and wrapped nowrap cells while passing ellipsis cells", async () => {
    const squeezeBadHtml = join(tmpDir, "squeeze-bad.html");
    const squeezeGoodHtml = join(tmpDir, "squeeze-good.html");
    const squeezeStyle = (variant: "bad" | "good"): string => `
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  .users-row { display: grid; grid-template-columns: minmax(0, 1fr) ${variant === "bad" ? "124px" : "auto"}; gap: 8px; width: 520px; align-items: center; }
  .actions { display: flex; gap: 6px; justify-content: flex-end; }
  .btn { height: 36px; padding: 0 12px; border: 1px solid #c7d0dc; border-radius: 6px; background: #ffffff; color: #161614; font: inherit; }
  .icon-btn { width: 36px; height: 36px;${variant === "bad" ? "" : " flex-shrink: 0;"} padding: 0 5px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid #c7d0dc; border-radius: 6px; background: #ffffff; }
  .icon-btn svg { width: 16px; height: 16px; flex-shrink: 0; }
  .hw { width: 220px; display: flex; gap: 8px; align-items: center; }
  .hardware-pill { display: inline-block;${variant === "bad" ? " width: 80px; overflow: hidden;" : ""} white-space: nowrap; padding: 2px 8px; border-radius: 999px; background: #fdecec; color: #8a1c1c; font-size: 12px; }
  table.people { table-layout: fixed; width: ${variant === "bad" ? "360px" : "640px"}; border-collapse: collapse; margin-top: 16px; }
  table.people th, table.people td { border-bottom: 1px solid #e2e8f0; padding: 6px 8px; text-align: left; }
  table.people th { overflow: hidden; white-space: nowrap; }
  th.col-primary { width: ${variant === "bad" ? "48px" : "88px"}; }
  th.col-no { width: 34px; padding: 6px 12px; }
  table.people th.col-no { overflow: visible; }
  td.email { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }`;
    const squeezeBody = (address: string): string => `
  <main>
    <div class="users-row">
      <span>Jane Owner</span>
      <div class="actions">
        <button class="btn" type="button">Resend invite</button>
        <button class="icon-btn" type="button" aria-label="Remove"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" stroke="#161614"/></svg></button>
      </div>
    </div>
    <div class="hw"><span>Front door</span><span class="hardware-pill">Device missing</span></div>
    <table class="people">
      <thead><tr><th class="col-no">No.</th><th>Name</th><th class="col-primary">Primary</th><th>Email</th><th>Address</th></tr></thead>
      <tbody><tr><td>1</td><td>Jane Owner</td><td>Yes</td><td class="email">jane.owner.with.a.very.long.mailbox@example-company.com</td><td data-nowrap>${address}</td></tr></tbody>
    </table>
  </main>`;
    const squeezePage = (variant: "bad" | "good", address: string): string =>
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>${squeezeStyle(variant)}
</style></head>
<body>${squeezeBody(address)}
</body>
</html>`;

    // H27 live defects: 36px Remove icon button flex-shrunk inside a 124px grid track,
    // clipped "Device missing" pill, clipped "Primary" th, wrapped data-nowrap address cell.
    writeFileSync(
      squeezeBadHtml,
      squeezePage("bad", "1234 North Riverside Avenue, Springfield"),
      "utf8",
    );
    // Fixed: auto track + flex-shrink: 0, pill fits, wider th, short nowrap cell. Also holds
    // an intentional ellipsis email td and a "No." th that spills only into its own padding.
    writeFileSync(squeezeGoodHtml, squeezePage("good", "1234 N Riverside Ave"), "utf8");

    const args = (file: string): string[] => [
      "lint",
      "ui",
      file,
      "--profile",
      "dev-utility",
      "--viewports",
      "desktop,tablet-landscape",
      "--json",
      "--strict-public",
    ];

    const badRes = await runCli(args(squeezeBadHtml), tmpDir);
    expect(badRes.code).toBe(1);
    const badParsed = UiJsonOutputSchema.parse(JSON.parse(badRes.stdout));
    const hits = badParsed.findings.filter(
      (f) => f.rule === "layout/child-squeezed-below-declared",
    );
    for (const prefix of ["[desktop ", "[tablet-landscape 1024x768]"]) {
      const vpHits = hits.filter((f) => f.message.startsWith(prefix));
      expect(vpHits.length).toBe(4);
      const squeezed = vpHits.find((f) => f.message.includes('control "Remove" <button.icon-btn>'));
      expect(squeezed?.message).toContain("below its declared 36px width");
      const renderedPx = Number(squeezed?.message.match(/rendered (\d+)px/)?.[1]);
      expect(renderedPx).toBeLessThan(36 * 0.9);
      expect(
        vpHits.some(
          (f) =>
            f.message.includes('pill "Device missing" <span.hardware-pill>') &&
            f.message.includes("text clipped"),
        ),
      ).toBe(true);
      expect(
        vpHits.some(
          (f) =>
            f.message.includes('th "Primary" <th.col-primary>') &&
            f.message.includes("text clipped"),
        ),
      ).toBe(true);
      const wrapped = vpHits.find((f) => f.message.includes("marked data-nowrap wraps onto"));
      expect(Number(wrapped?.message.match(/wraps onto (\d+) lines/)?.[1])).toBeGreaterThanOrEqual(
        2,
      );
    }
    expect(hits.every((f) => (f.fix_hint ?? "").length > 0)).toBe(true);

    const goodRes = await runCli(args(squeezeGoodHtml), tmpDir);
    expect(goodRes.code).toBe(0);
    const goodParsed = UiJsonOutputSchema.parse(JSON.parse(goodRes.stdout));
    expect(goodParsed.findings).toEqual([]);
  }, 25000);

  test("layout/no-control-icon-wrap catches stacked icons and left-hugging dropdown chevrons while passing aligned flex controls and vertical tiles", async () => {
    const badHtml = join(tmpDir, "control-icon-wrap-bad.html");
    const goodHtml = join(tmpDir, "control-icon-wrap-good.html");

    const baseCss = `
  * { box-sizing: border-box; }
  svg { display: block; vertical-align: middle; }
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  .stack { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; }`;

    writeFileSync(
      badHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>${baseCss}
  .broken-dropdown { width: 320px; height: 36px; padding: 0 8px; border: 1px solid #c6ccda; border-radius: 6px; background: #e7eaf2; text-align: left; font-size: 12px; color: #1f2430; }
  .broken-dropdown svg { width: 16px; height: 16px; }
  .broken-clip { height: 32px; padding: 0 10px; border: 1px solid transparent; border-radius: 6px; background: #c2410c; color: #ffffff; font-size: 12px; }
  .broken-clip svg { width: 14px; height: 14px; }
  .left-chevron { display: inline-flex; align-items: center; gap: 4px; width: 320px; height: 36px; padding: 0 8px; border: 1px solid #c6ccda; border-radius: 6px; background: #e7eaf2; text-align: left; font-size: 12px; color: #1f2430; }
  .left-chevron svg { width: 16px; height: 16px; flex-shrink: 0; }
</style></head>
<body>
  <main class="stack">
    <button type="button" aria-haspopup="dialog" aria-label="Monitor store" class="broken-dropdown">
      <span>1477 Middletown</span>
      <svg viewBox="0 0 24 24"><path d="M7 15l5 5 5-5M7 9l5-5 5 5" stroke="currentColor" fill="none" /></svg>
    </button>
    <button type="button" class="broken-clip">
      <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" stroke="currentColor" fill="none" /></svg>
      <span>Clipping</span>
    </button>
    <button type="button" aria-haspopup="dialog" aria-label="District picker" class="left-chevron">
      <span>Midwest</span>
      <svg viewBox="0 0 24 24"><path d="M7 15l5 5 5-5M7 9l5-5 5 5" stroke="currentColor" fill="none" /></svg>
    </button>
  </main>
</body>
</html>`,
      "utf8",
    );

    writeFileSync(
      goodHtml,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>${baseCss}
  .fixed-dropdown { display: inline-flex; align-items: center; gap: 4px; width: 320px; height: 36px; padding: 0 8px; border: 1px solid #c6ccda; border-radius: 6px; background: #e7eaf2; text-align: left; font-size: 12px; color: #1f2430; }
  .fixed-dropdown span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fixed-dropdown svg { width: 16px; height: 16px; flex-shrink: 0; }
  .fixed-clip { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; padding: 0 10px; border: 1px solid transparent; border-radius: 6px; background: #c2410c; color: #ffffff; font-size: 12px; }
  .fixed-clip svg { width: 14px; height: 14px; flex-shrink: 0; }
  .vertical-tile { display: inline-flex; flex-direction: column; align-items: center; gap: 4px; padding: 8px 12px; border: 1px solid #c6ccda; border-radius: 8px; background: #ffffff; color: #1f2430; font-size: 12px; }
  .vertical-tile svg { width: 18px; height: 18px; }
  .card-btn { display: block; width: 260px; padding: 10px; border: 1px solid #c6ccda; border-radius: 8px; background: #ffffff; color: #1f2430; text-align: left; }
  .card-btn-head { display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 13px; }
  .card-btn-head svg { width: 14px; height: 14px; flex-shrink: 0; }
  .card-btn p { margin: 4px 0 0; font-size: 12px; color: #5f667a; }
</style></head>
<body>
  <main class="stack">
    <button type="button" aria-haspopup="dialog" aria-label="Monitor store" class="fixed-dropdown">
      <span>1477 Middletown</span>
      <svg viewBox="0 0 24 24"><path d="M7 15l5 5 5-5M7 9l5-5 5 5" stroke="currentColor" fill="none" /></svg>
    </button>
    <button type="button" class="fixed-clip">
      <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" stroke="currentColor" fill="none" /></svg>
      <span>Clipping</span>
    </button>
    <button type="button" class="vertical-tile">
      <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" stroke="currentColor" fill="none" /></svg>
      <span>Home</span>
    </button>
    <button type="button" class="card-btn">
      <div class="card-btn-head">
        <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" stroke="currentColor" fill="none" /></svg>
        <span>Store summary</span>
      </div>
      <p>Updated 2 minutes ago</p>
    </button>
  </main>
</body>
</html>`,
      "utf8",
    );

    const args = (file: string) => [
      "lint",
      "ui",
      file,
      "--profile",
      "dev-utility",
      "--viewports",
      "desktop",
      "--json",
      "--strict-public",
    ];

    const badRes = await runCli(args(badHtml), tmpDir);
    expect(badRes.code).toBe(1);
    const badParsed = UiJsonOutputSchema.parse(JSON.parse(badRes.stdout));
    const hits = badParsed.findings.filter((f) => f.rule === "layout/no-control-icon-wrap");
    expect(hits.length).toBe(3);
    expect(
      hits.some((f) => f.message.includes("Monitor store") && f.message.includes("below")),
    ).toBe(true);
    expect(hits.some((f) => f.message.includes("Clipping") && f.message.includes("above"))).toBe(
      true,
    );
    expect(
      hits.some((f) => f.message.includes("District picker") && f.message.includes("right edge")),
    ).toBe(true);
    expect(hits.every((f) => (f.fix_hint ?? "").length > 0)).toBe(true);

    const goodRes = await runCli(args(goodHtml), tmpDir);
    expect(goodRes.code).toBe(0);
    const goodParsed = UiJsonOutputSchema.parse(JSON.parse(goodRes.stdout));
    expect(goodParsed.findings.filter((f) => f.rule === "layout/no-control-icon-wrap")).toEqual([]);
  }, 25000);
});
