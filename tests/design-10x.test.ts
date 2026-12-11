import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { launchChromium } from "../src/browser.ts";
import { parseArgs, parseViewportsFlag } from "../src/cli.ts";

const BIN = resolve(import.meta.dir, "..", "bin", "design");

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

function readPngDimensions(pngPath: string): { width: number; height: number } {
  const buf = readFileSync(pngPath);
  expect(buf.subarray(12, 16).toString("ascii")).toBe("IHDR");
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

let tmpDir = "";
let fixturePngBefore = "";
let fixturePngAfter = "";

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "design-10x-test-"));
  fixturePngBefore = join(tmpDir, "before.png");
  fixturePngAfter = join(tmpDir, "after.png");

  // Create two real 320x180 PNG images via ffmpeg for report compare tests
  for (const [dest, color] of [
    [fixturePngBefore, "#e2e8f0"],
    [fixturePngAfter, "#dbeafe"],
  ] as const) {
    const ff = Bun.spawn(
      [
        "ffmpeg",
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=c=${color}:s=320x180:d=0.1`,
        "-frames:v",
        "1",
        dest,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(await ff.exited).toBe(0);
  }
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("1. Responsive viewport presets", () => {
  test("parseViewportsFlag supports all 5 presets and 'all' shorthand", () => {
    expect(parseViewportsFlag("all")).toEqual([
      "desktop",
      "laptop",
      "tablet-landscape",
      "tablet",
      "mobile",
    ]);
    expect(parseViewportsFlag("laptop,tablet-landscape,tablet,laptop")).toEqual([
      "laptop",
      "tablet-landscape",
      "tablet",
    ]);
    expect(() => parseViewportsFlag("ultrawide")).toThrow(/Invalid viewport 'ultrawide'/);
  });

  test("parseArgs accepts new audit, proto, and report --audience flags", () => {
    const auditCmd = parseArgs(["audit", "audit.toml", "--viewports", "all", "--fail-on-error"]);
    expect(auditCmd.kind).toBe("audit");
    if (auditCmd.kind === "audit") {
      expect(auditCmd.viewports).toEqual([
        "desktop",
        "laptop",
        "tablet-landscape",
        "tablet",
        "mobile",
      ]);
      expect(auditCmd.failOnError).toBe(true);
    }

    const protoCmd = parseArgs(["proto", "proto.toml", "--lint", "--board", "--json"]);
    expect(protoCmd.kind).toBe("proto");
    if (protoCmd.kind === "proto") {
      expect(protoCmd.lint).toBe(true);
      expect(protoCmd.boardOverride).toBe(true);
    }

    const reportCmd = parseArgs([
      "report",
      "build",
      "spec.json",
      "--out",
      "out.html",
      "--audience",
      "team",
    ]);
    expect(reportCmd.kind).toBe("report-build");
    if (reportCmd.kind === "report-build") {
      expect(reportCmd.audience).toBe("team");
    }
  });

  test("design lint ui --viewports all evaluates all 5 dimensions without false-firing mobile rules on tablet/laptop", async () => {
    const pagePath = join(tmpDir, "responsive-page.html");
    // Has a 24px button on desktop/tablet/laptop (fine on wide) and 34px on mobile (<= 480px),
    // plus an 80px header on wide (fine <= 88px) and 56px on mobile (fine <= 72px),
    // and intentionally overflows only at tablet (768px) via a 900px block hidden on mobile.
    writeFileSync(
      pagePath,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 80px; padding: 0 20px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 20px; }
  main { padding: 16px 20px; }
  button { height: 24px; padding: 2px 10px; background: #1d4ed8; color: #ffffff; border: 0; border-radius: 4px; }
  .tablet-wide-table { width: 900px; height: 24px; background: #f3f4f6; }
  @media (max-width: 480px) {
    header { height: 56px; }
    button { height: 34px; }
    .tablet-wide-table { width: 100%; }
  }
</style>
</head>
<body>
  <header><h1>Inventory</h1></header>
  <main>
    <button type="button">Filter</button>
    <div class="tablet-wide-table">Wide content</div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const res = await runCli(
      ["lint", "ui", pagePath, "--viewports", "all", "--json", "--strict-public"],
      tmpDir,
    );
    expect(res.code).toBe(1);
    const parsed = JSON.parse(res.stdout) as {
      viewports: string[];
      findings: { rule: string; message: string }[];
    };
    expect(parsed.viewports).toEqual([
      "desktop:1440x900",
      "laptop:1280x800",
      "tablet-landscape:1024x768",
      "tablet:768x1024",
      "mobile:390x844",
    ]);
    // Overflow fires ONLY on tablet (768x1024), not desktop/laptop/tablet-landscape/mobile
    const overflowFindings = parsed.findings.filter((f) => f.rule === "overflow-x");
    expect(overflowFindings.length).toBe(1);
    expect(overflowFindings[0]?.message).toContain("[tablet 768x1024]");
    // Mobile-only rules must not fire on tablet/tablet-landscape/laptop
    expect(parsed.findings.some((f) => f.rule === "mobile/tap-target-size")).toBe(false);
    expect(parsed.findings.some((f) => f.rule === "mobile/header-height-cap")).toBe(false);
  }, 30_000);
});

describe("2. Structural product taste checks (no_left_sidebar & required_font_families)", () => {
  test("prove-failure-first & clean pass for no_left_sidebar, required_font_families, and context output", async () => {
    const projDir = join(tmpDir, "product-taste-proj");
    mkdirSync(join(projDir, ".design", "profiles"), { recursive: true });
    writeFileSync(join(projDir, ".design", "config.toml"), `profile = "product-strict"\n`, "utf8");
    writeFileSync(
      join(projDir, ".design", "profiles", "product-strict.toml"),
      `id = "product-strict"
mode = "utility"

[intent]
audience = "Product operator"
job = "Manage daily operations"
cadence = "Daily"

[hierarchy]
focal_point = "Primary workspace"
header_style = "Compact top bar"
grouping = ["Top bar navigation"]

[anti_patterns]
ban = ["Vertical left-rail sidebar", "Marketing serif fonts in product UI"]

[budgets]
max_header_height_px = 88
max_font_size_px = 28
max_hue_buckets = 2
no_left_sidebar = true
required_font_families = ["Inter", "Plus Jakarta Sans"]
`,
      "utf8",
    );

    // Verify design context surfaces both fields in JSON and text
    const ctxJsonRes = await runCli(["context", "--json", "--strict-public"], projDir);
    expect(ctxJsonRes.code).toBe(0);
    const ctxJson = JSON.parse(ctxJsonRes.stdout) as {
      active_profile: {
        budgets: {
          no_left_sidebar?: boolean;
          required_font_families?: string[];
          flags: string[];
        };
      };
    };
    expect(ctxJson.active_profile.budgets.no_left_sidebar).toBe(true);
    expect(ctxJson.active_profile.budgets.required_font_families).toEqual([
      "Inter",
      "Plus Jakarta Sans",
    ]);
    expect(ctxJson.active_profile.budgets.flags).toContain("no-left-sidebar");

    const ctxTextRes = await runCli(["context", "--strict-public"], projDir);
    expect(ctxTextRes.code).toBe(0);
    expect(ctxTextRes.stdout).toContain("no_left_sidebar: true");
    expect(ctxTextRes.stdout).toContain("required_font_families: Inter, Plus Jakarta Sans");

    // Bad page: vertical left sidebar + wrong serif font family
    const badPage = join(projDir, "bad-product.html");
    writeFileSync(
      badPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Georgia, serif; background: #ffffff; color: #161614; display: flex; }
  aside.rail { width: 220px; height: 700px; padding: 16px; border-right: 1px solid #d4d0c5; display: flex; flex-direction: column; gap: 12px; }
  aside.rail a { display: block; color: #161614; text-decoration: none; padding: 6px 0; }
  main { flex: 1; padding: 20px; }
  h1 { margin: 0 0 12px; font-size: 22px; }
</style>
</head>
<body>
  <aside class="rail">
    <a href="#overview">Overview</a>
    <a href="#orders">Orders</a>
    <a href="#customers">Customers</a>
    <a href="#settings">Settings</a>
  </aside>
  <main>
    <h1>Operations</h1>
    <p>Active queue is clear.</p>
  </main>
</body>
</html>`,
      "utf8",
    );

    const badRes = await runCli(
      ["lint", "ui", badPage, "--viewports", "desktop", "--json", "--strict-public"],
      projDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = JSON.parse(badRes.stdout) as {
      findings: { rule: string; fix_hint?: string }[];
    };
    const sidebarFinding = badParsed.findings.find((f) => f.rule === "layout/no-left-sidebar");
    const fontFinding = badParsed.findings.find(
      (f) => f.rule === "typography/required-font-family",
    );
    expect(sidebarFinding).toBeDefined();
    expect(sidebarFinding?.fix_hint).toBeTruthy();
    expect(fontFinding).toBeDefined();
    expect(fontFinding?.fix_hint).toBeTruthy();

    // Clean page: compact top nav + Inter font family
    const cleanPage = join(projDir, "clean-product.html");
    writeFileSync(
      cleanPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Inter", system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 56px; padding: 0 24px; display: flex; align-items: center; gap: 20px; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  nav { display: flex; gap: 16px; }
  nav a { color: #161614; text-decoration: none; }
  main { padding: 20px 24px; }
</style>
</head>
<body>
  <header>
    <h1>Operations</h1>
    <nav>
      <a href="#overview">Overview</a>
      <a href="#orders">Orders</a>
      <a href="#customers">Customers</a>
    </nav>
  </header>
  <main>
    <h2>Queue</h2>
    <p>Active queue is clear.</p>
  </main>
</body>
</html>`,
      "utf8",
    );

    const cleanRes = await runCli(
      ["lint", "ui", cleanPage, "--viewports", "desktop", "--json", "--strict-public"],
      projDir,
    );
    expect(cleanRes.code).toBe(0);
    const cleanParsed = JSON.parse(cleanRes.stdout) as { findings: unknown[] };
    expect(cleanParsed.findings).toHaveLength(0);
  }, 30_000);
});

describe("3. Multi-page multi-viewport design audit & rule discovery", () => {
  test("design audit captures screenshots, telemetry, audit.json, and deterministic suggested_rules", async () => {
    const auditDir = join(tmpDir, "audit-fixture");
    mkdirSync(auditDir, { recursive: true });

    const routeA = join(auditDir, "route-a.html");
    const routeB = join(auditDir, "route-b.html");
    const initScript = join(auditDir, "init.js");

    writeFileSync(initScript, `window.__DESIGN_AUDIT_INIT__ = true;\n`, "utf8");

    const makeRouteHtml = (title: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; }
  header { height: 56px; padding: 0 20px; display: flex; align-items: center; border-bottom: 1px solid #e5e7eb; }
  header h1 { margin: 0; font-size: 18px; }
  .eyebrow { text-transform: uppercase; letter-spacing: 1.5px; font-size: 11px; }
  .wide-strip { width: 900px; height: 24px; background: #f3f4f6; }
  main { padding: 16px 20px; }
  select { height: 32px; border-radius: 6px; }
</style>
</head>
<body>
  <header><h1>${title}</h1></header>
  <main>
    <div class="eyebrow">SECTION KICKER</div>
    <select aria-label="Filter"><option>All</option><option>Active</option></select>
    <div class="wide-strip">Wide table strip</div>
  </main>
</body>
</html>`;

    writeFileSync(routeA, makeRouteHtml("Orders"), "utf8");
    writeFileSync(routeB, makeRouteHtml("Customers"), "utf8");

    const manifestPath = join(auditDir, "audit.toml");
    writeFileSync(
      manifestPath,
      `out_dir = "out"
viewports = ["desktop", "tablet"]
init_script = "init.js"
wait_ms = 50

[[routes]]
name = "orders"
url = "route-a.html"

[[routes]]
name = "customers"
url = "route-b.html"
`,
      "utf8",
    );

    // Default exit code is 0 even when findings exist (discovery mode)
    const res = await runCli(["audit", manifestPath, "--json", "--strict-public"], auditDir);
    expect(res.code).toBe(0);

    const parsed = JSON.parse(res.stdout) as {
      audit_json: string;
      runs: {
        route: string;
        viewport: string;
        screenshot: string;
        telemetry: {
          nativeSelectCount: number;
          overflowPx: number;
          fontFamilies: Record<string, number>;
          fontSizesPx: Record<string, number>;
        };
      }[];
      rollup: {
        total_routes: number;
        total_runs: number;
        error_count: number;
        routes_with_native_select: string[];
      };
      suggested_rules: { id: string }[];
    };

    expect(existsSync(parsed.audit_json)).toBe(true);
    expect(parsed.rollup.total_routes).toBe(2);
    expect(parsed.rollup.total_runs).toBe(4);
    expect(parsed.rollup.error_count).toBeGreaterThan(0);
    expect(parsed.rollup.routes_with_native_select).toEqual(["customers", "orders"]);

    for (const run of parsed.runs) {
      expect(existsSync(run.screenshot)).toBe(true);
      const dims = readPngDimensions(run.screenshot);
      expect(dims.width).toBeGreaterThan(0);
      expect(run.telemetry.nativeSelectCount).toBe(1);
    }

    const suggestedIds = parsed.suggested_rules.map((s) => s.id);
    expect(suggestedIds).toContain("components/no-native-select");
    expect(suggestedIds).toContain("layout/responsive-overflow");
    expect(suggestedIds).toContain("copy/ban-eyebrows");

    // With --fail-on-error, exits 1 when errors are present
    const failRes = await runCli(
      ["audit", manifestPath, "--fail-on-error", "--strict-public"],
      auditDir,
    );
    expect(failRes.code).toBe(1);
  }, 30_000);
});

describe("4. Report builder upgrades (walkthrough, --audience, compare)", () => {
  test("walkthrough profile + --audience filtering + compare block pass design lint report with 0 findings", async () => {
    const specPath = join(tmpDir, "walkthrough-spec.json");
    const teamOut = join(tmpDir, "walkthrough-team.html");
    const allOut = join(tmpDir, "walkthrough-all.html");

    writeFileSync(
      specPath,
      JSON.stringify(
        {
          title: "Checkout Flow Review",
          profile: "walkthrough",
          timestamp: "2026-12-11 17:30 UTC",
          verdict: "Ready for release",
          callout: {
            title: "Internal deployment note",
            text: "Rotate internal feature flag after merge.",
            tone: "neutral",
            audience: "internal",
          },
          strip: {
            items: [{ label: "Internal cluster", value: "us-east-prod" }],
            audience: "internal",
          },
          sections: [
            {
              kind: "text",
              heading: "Internal Ops Checklist",
              paragraphs: ["Only internal engineers should see this section."],
              audience: "internal",
            },
            {
              kind: "text",
              heading: "Summary for Team",
              paragraphs: ["Updated checkout layout keeps primary actions aligned on one row."],
              audience: ["team", "exec"],
            },
            {
              kind: "compare",
              heading: "Header Comparison",
              note: "Single-row header removes horizontal overflow on tablet.",
              before: {
                src: fixturePngBefore,
                alt: "Header before fix",
                label: "Before fix",
              },
              after: {
                src: fixturePngAfter,
                alt: "Header after fix",
                label: "After fix",
              },
            },
            {
              kind: "details",
              summary: "Appendix",
              blocks: [
                {
                  kind: "text",
                  paragraphs: ["Secret internal trace."],
                  audience: "internal",
                },
                {
                  kind: "text",
                  paragraphs: ["Shared team verification notes."],
                  audience: "team",
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const teamRes = await runCli(
      [
        "report",
        "build",
        specPath,
        "--out",
        teamOut,
        "--audience",
        "team",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(teamRes.code).toBe(0);
    const teamParsed = JSON.parse(teamRes.stdout) as {
      profile: string;
      audience: string | null;
      embedded_images: number;
      lint_ran: boolean;
      findings: unknown[];
    };
    expect(teamParsed.profile).toBe("walkthrough");
    expect(teamParsed.audience).toBe("team");
    expect(teamParsed.embedded_images).toBe(2);
    expect(teamParsed.lint_ran).toBe(true);
    expect(teamParsed.findings).toHaveLength(0);

    const teamHtml = readFileSync(teamOut, "utf8");
    expect(teamHtml).toContain("profile-walkthrough");
    expect(teamHtml).toContain("walkthrough-step-num");
    expect(teamHtml).toContain("compare-grid");
    expect(teamHtml).toContain("Summary for Team");
    expect(teamHtml).toContain("Shared team verification notes.");
    expect(teamHtml).not.toContain("Internal deployment note");
    expect(teamHtml).not.toContain("us-east-prod");
    expect(teamHtml).not.toContain("Internal Ops Checklist");
    expect(teamHtml).not.toContain("Secret internal trace.");

    // Without --audience, internal blocks are included
    const allRes = await runCli(
      ["report", "build", specPath, "--out", allOut, "--no-lint", "--strict-public"],
      tmpDir,
    );
    expect(allRes.code).toBe(0);
    const allHtml = readFileSync(allOut, "utf8");
    expect(allHtml).toContain("Internal deployment note");
    expect(allHtml).toContain("Internal Ops Checklist");
  }, 30_000);
});

describe("5. Live-app overlay prototyping + interactive pan/zoom board", () => {
  test("design proto injects CSS/JS overlays, captures 2x PNGs, and emits valid board.html with ?solo=<id>", async () => {
    const protoDir = join(tmpDir, "proto-fixture");
    mkdirSync(protoDir, { recursive: true });

    const baseApp = join(protoDir, "app.html");
    writeFileSync(
      baseApp,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; }
  header { height: 56px; padding: 0 20px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  main { padding: 20px; }
</style>
</head>
<body>
  <header><h1 id="app-title">Live Dashboard</h1></header>
  <main><p id="app-body">Original live state</p></main>
</body>
</html>`,
      "utf8",
    );

    const overlayCss = join(protoDir, "overlay.css");
    const overlayJs = join(protoDir, "overlay.js");
    writeFileSync(overlayCss, `body { background: #f8fafc; }\n`, "utf8");
    writeFileSync(
      overlayJs,
      `document.getElementById("app-body").textContent = "Injected from file overlay";\n`,
      "utf8",
    );

    const manifestPath = join(protoDir, "proto.toml");
    writeFileSync(
      manifestPath,
      `title = "Dashboard Variants"
out_dir = "out"
board = true

[[frames]]
id = "variant-a"
name = "Inline Overlay"
url = "app.html"
width = 800
height = 500
wait_ms = 50
inject_css = "header { border-bottom: 2px solid #2557d6; }"
inject_js = "document.getElementById('app-title').textContent = 'Variant A Live';"
note = "Inline CSS and JS overlay"

[[frames]]
id = "variant-b"
name = "File Overlay"
url = "app.html"
width = 640
height = 480
wait_ms = 50
inject_css = "overlay.css"
inject_js = "overlay.js"
note = "File-backed CSS and JS overlay"
`,
      "utf8",
    );

    const res = await runCli(
      ["proto", manifestPath, "--lint", "--json", "--strict-public"],
      protoDir,
    );
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      board_html: string | null;
      lint_ran: boolean;
      frames: {
        id: string;
        width: number;
        height: number;
        png: string;
        findings: unknown[];
      }[];
    };

    expect(parsed.lint_ran).toBe(true);
    expect(parsed.board_html).toBeTruthy();
    expect(parsed.frames).toHaveLength(2);

    // Check 2x PNG dimensions
    const f0 = parsed.frames[0];
    const f1 = parsed.frames[1];
    expect(f0).toBeDefined();
    expect(f1).toBeDefined();
    if (f0 && f1) {
      expect(readPngDimensions(f0.png)).toEqual({ width: 1600, height: 1000 });
      expect(readPngDimensions(f1.png)).toEqual({ width: 1280, height: 960 });
      expect(f0.findings).toHaveLength(0);
      expect(f1.findings).toHaveLength(0);
    }

    // Verify board.html is Folio-CSP safe (no localStorage/sessionStorage/contentDocument/<base>)
    const boardPath = parsed.board_html ?? "";
    const boardHtml = readFileSync(boardPath, "utf8");
    expect(boardHtml).not.toMatch(
      /\blocalStorage\b|\bsessionStorage\b|\bcontentDocument\b|<base\b/i,
    );

    // Verify board.html and board.html?solo=variant-a in real Chromium
    const browser = await launchChromium();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(String(e)));

      const boardUrl = pathToFileURL(boardPath).href;
      await page.goto(boardUrl, { waitUntil: "load" });
      const jumpCount = await page.locator(".pb-jump button").count();
      expect(jumpCount).toBe(2);
      const itemCount = await page.locator(".pb-item").count();
      expect(itemCount).toBe(2);
      const ctrlCount = await page.locator(".pb-controls button").count();
      expect(ctrlCount).toBe(5);
      expect(errors).toHaveLength(0);

      // Test ?solo=variant-a clean 1:1 view
      await page.goto(`${boardUrl}?solo=variant-a`, { waitUntil: "load" });
      const soloWrap = page.locator('[data-solo-id="variant-a"]');
      expect(await soloWrap.count()).toBe(1);
      const box = await soloWrap.boundingBox();
      expect(box?.width).toBe(800);
      expect(box?.height).toBe(500);
      // No canvas chrome in solo mode
      expect(await page.locator(".pb-topbar").count()).toBe(0);
      expect(await page.locator(".pb-controls").count()).toBe(0);
      expect(errors).toHaveLength(0);

      await ctx.close();
    } finally {
      await browser.close();
    }
  }, 30_000);
});
