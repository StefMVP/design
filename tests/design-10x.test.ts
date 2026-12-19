import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildAuditRollup, generateSuggestedRules } from "../src/audit.ts";
import { launchChromium } from "../src/browser.ts";
import { parseArgs, parseViewportsFlag } from "../src/cli.ts";
import { CORE_PROFILES, resolveBudget } from "../src/profiles.ts";
import { renderProtoBoardHtml } from "../src/proto.ts";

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

    // Master-detail <aside class="mh-card"> inside <main> below top header/tabs must NOT false-positive
    const masterDetailPage = join(projDir, "master-detail-aside.html");
    writeFileSync(
      masterDetailPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Inter", system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 56px; padding: 0 20px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  .tabs { height: 48px; padding: 0 20px; display: flex; align-items: center; gap: 16px; border-bottom: 1px solid #e5e7eb; }
  main { padding: 16px 16px 24px; display: flex; gap: 20px; }
  aside.mh-card { width: 220px; height: 500px; padding: 14px; border: 1px solid #d4d0c5; border-radius: 8px; display: flex; flex-direction: column; gap: 10px; }
  aside.mh-card button { text-align: left; background: #f8fafc; color: #161614; border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px 10px; }
  section.detail { flex: 1; }
</style>
</head>
<body>
  <header><h1>Saved Lists</h1></header>
  <div class="tabs"><span>All Lists</span><span>Shared</span></div>
  <main>
    <aside class="mh-card">
      <button type="button">VIP Customers</button>
      <button type="button">At-Risk Accounts</button>
      <button type="button">Weekend Buyers</button>
      <button type="button">High Margin</button>
    </aside>
    <section class="detail">
      <h2>VIP Customers</h2>
      <p>Showing 42 active members.</p>
    </section>
  </main>
</body>
</html>`,
      "utf8",
    );

    const masterDetailRes = await runCli(
      ["lint", "ui", masterDetailPage, "--viewports", "desktop", "--json", "--strict-public"],
      projDir,
    );
    expect(masterDetailRes.code).toBe(0);
    const masterDetailParsed = JSON.parse(masterDetailRes.stdout) as {
      findings: { rule: string }[];
    };
    expect(masterDetailParsed.findings.some((f) => f.rule === "layout/no-left-sidebar")).toBe(
      false,
    );

    // Real <nav> left rail at top-left (even inside <main>) STILL fails layout/no-left-sidebar
    const navRailPage = join(projDir, "nav-rail.html");
    writeFileSync(
      navRailPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Inter", system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 56px; padding: 0 20px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  main { padding: 56px 16px 24px; display: flex; gap: 20px; }
  nav.left-rail { width: 220px; height: 500px; padding: 14px; border-right: 1px solid #d4d0c5; display: flex; flex-direction: column; gap: 10px; }
  nav.left-rail a { color: #161614; text-decoration: none; padding: 6px 0; }
</style>
</head>
<body>
  <header><h1>Workspace</h1></header>
  <main>
    <nav class="left-rail">
      <a href="#home">Home</a>
      <a href="#reports">Reports</a>
      <a href="#billing">Billing</a>
      <a href="#team">Team</a>
    </nav>
    <section><h2>Overview</h2><p>Active workspace.</p></section>
  </main>
</body>
</html>`,
      "utf8",
    );

    const navRailRes = await runCli(
      ["lint", "ui", navRailPage, "--viewports", "desktop", "--json", "--strict-public"],
      projDir,
    );
    expect(navRailRes.code).toBe(1);
    const navRailParsed = JSON.parse(navRailRes.stdout) as { findings: { rule: string }[] };
    expect(navRailParsed.findings.some((f) => f.rule === "layout/no-left-sidebar")).toBe(true);

    // Master-detail <nav> record list inside <main> below top nav + page header + tabs + filter bar passes
    const deepMasterDetailNavPage = join(projDir, "deep-master-detail-nav.html");
    writeFileSync(
      deepMasterDetailNavPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Inter", system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 56px; padding: 0 20px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  main { padding: 16px; }
  .hub-head { height: 140px; padding-bottom: 12px; }
  .layout { display: flex; gap: 16px; }
  nav.record-list { width: 210px; height: 520px; padding: 10px; border: 1px solid #d4d0c5; border-radius: 8px; display: flex; flex-direction: column; gap: 8px; }
  nav.record-list a { color: #161614; text-decoration: none; padding: 6px 8px; border-radius: 6px; }
</style>
</head>
<body>
  <header><h1>Hardware Hub</h1></header>
  <main>
    <div class="hub-head"><h2>Deployments</h2></div>
    <div class="layout">
      <nav class="record-list" aria-label="Deployments">
        <a href="#d1">Store 101</a>
        <a href="#d2">Store 102</a>
        <a href="#d3">Store 103</a>
      </nav>
      <section><p>Deployment details.</p></section>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );
    const deepNavRes = await runCli(
      [
        "lint",
        "ui",
        deepMasterDetailNavPage,
        "--viewports",
        "desktop",
        "--json",
        "--strict-public",
      ],
      projDir,
    );
    expect(deepNavRes.code).toBe(0);
    const deepNavParsed = JSON.parse(deepNavRes.stdout) as { findings: { rule: string }[] };
    expect(deepNavParsed.findings.some((f) => f.rule === "layout/no-left-sidebar")).toBe(false);
  }, 45_000);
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

  test("design proto executes inject_css and inject_js cleanly on strict-CSP (script-src 'none') HTTP pages", async () => {
    const cspDir = join(tmpDir, "proto-strict-csp");
    mkdirSync(cspDir, { recursive: true });

    const server = Bun.serve({
      port: 0,
      fetch() {
        const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Strict CSP App</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; }
  header { height: 56px; padding: 0 20px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  main { padding: 20px; }
  .eyebrow { text-transform: uppercase; letter-spacing: 1.5px; font-size: 11px; }
</style>
</head>
<body>
  <header><h1 id="csp-title">Production Shell</h1></header>
  <main>
    <div id="remove-me" class="eyebrow">CSP GATE CHECK</div>
    <p id="csp-body">Original state</p>
  </main>
</body>
</html>`;
        return new Response(html, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy":
              "default-src 'self'; script-src 'none'; script-src-elem 'none'; style-src 'unsafe-inline'",
          },
        });
      },
    });

    try {
      const manifestPath = join(cspDir, "proto.toml");
      writeFileSync(
        manifestPath,
        `title = "Strict CSP Overlay"
out_dir = "out"
board = false

[[frames]]
id = "csp-overlay"
name = "Strict CSP Frame"
url = "http://127.0.0.1:${server.port}/"
width = 800
height = 500
wait_ms = 50
inject_css = "header { border-bottom: 2px solid #2557d6; }"
inject_js = "document.getElementById('remove-me')?.remove(); document.getElementById('csp-title').textContent = 'Overlay Applied'; document.getElementById('csp-body').textContent = 'Injected under strict CSP';"
`,
        "utf8",
      );

      const res = await runCli(
        ["proto", manifestPath, "--lint", "--json", "--strict-public"],
        cspDir,
      );
      expect(res.code).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        frames: { id: string; png: string; findings: { rule: string; message: string }[] }[];
      };
      expect(parsed.frames).toHaveLength(1);
      const frame = parsed.frames[0];
      expect(frame).toBeDefined();
      if (frame) {
        expect(existsSync(frame.png)).toBe(true);
        // Zero findings proves inject_js removed .eyebrow AND no CSP console error occurred
        expect(frame.findings).toHaveLength(0);
      }
    } finally {
      server.stop(true);
    }
  }, 30_000);
});

describe("6. Clipped controls & collapsed tab overlap detection", () => {
  test("layout/no-clipped-controls catches clipped filter controls/chips while passing scrollable/wrapping containers", async () => {
    const clipDir = join(tmpDir, "clipped-controls");
    mkdirSync(clipDir, { recursive: true });

    const badClipPage = join(clipDir, "bad-clipped.html");
    writeFileSync(
      badClipPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 56px; padding: 0 20px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  main { padding: 16px; }
  .filter-card { width: 320px; overflow-x: hidden; border: 1px solid #d4d0c5; border-radius: 8px; padding: 10px; display: flex; align-items: center; gap: 8px; white-space: nowrap; }
  .filter-card select, .filter-card button, .filter-card .rule-chip { flex: 0 0 auto; height: 32px; padding: 4px 12px; font-size: 13px; }
  .filter-card button { background: #1d4ed8; color: #ffffff; border: 0; border-radius: 6px; }
  .filter-card .rule-chip { display: inline-flex; align-items: center; background: #f3f4f6; color: #161614; border-radius: 999px; }
</style>
</head>
<body>
  <header><h1>Promotions</h1></header>
  <main>
    <div class="filter-card">
      <button type="button">All Stores</button>
      <button type="button">Active Only</button>
      <select aria-label="Scope"><option>All Scopes</option></select>
      <button type="button">Custom</button>
      <span class="rule-chip">VIP Tier</span>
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
        badClipPage,
        "--viewports",
        "tablet-landscape,mobile",
        "--json",
        "--strict-public",
      ],
      clipDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = JSON.parse(badRes.stdout) as {
      findings: { rule: string; message: string; fix_hint?: string }[];
    };
    const clipped = badParsed.findings.filter((f) => f.rule === "layout/no-clipped-controls");
    expect(clipped.length).toBeGreaterThanOrEqual(4);
    expect(clipped.some((f) => f.message.includes("[tablet-landscape 1024x768]"))).toBe(true);
    expect(clipped.some((f) => f.message.includes("[mobile 390x844]"))).toBe(true);
    expect(clipped.some((f) => f.message.includes('"Custom"'))).toBe(true);
    expect(clipped.some((f) => f.message.includes('"VIP Tier"'))).toBe(true);
    expect(clipped[0]?.fix_hint).toBeTruthy();
    // Page itself has no document-level overflow-x
    expect(badParsed.findings.some((f) => f.rule === "overflow-x")).toBe(false);

    // Clean page: overflow-x: auto allows horizontal scrolling without clipping traps
    const cleanClipPage = join(clipDir, "clean-scrollable.html");
    writeFileSync(
      cleanClipPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 56px; padding: 0 20px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  main { padding: 16px; }
  .filter-card { width: 320px; overflow-x: auto; border: 1px solid #d4d0c5; border-radius: 8px; padding: 10px; display: flex; align-items: center; gap: 8px; white-space: nowrap; }
  .filter-card select, .filter-card button, .filter-card .rule-chip { flex: 0 0 auto; height: 32px; padding: 4px 12px; font-size: 13px; }
  .filter-card button { background: #1d4ed8; color: #ffffff; border: 0; border-radius: 6px; }
  .filter-card .rule-chip { display: inline-flex; align-items: center; background: #f3f4f6; color: #161614; border-radius: 999px; }
</style>
</head>
<body>
  <header><h1>Promotions</h1></header>
  <main>
    <div class="filter-card">
      <button type="button">All Stores</button>
      <button type="button">Active Only</button>
      <select aria-label="Scope"><option>All Scopes</option></select>
      <button type="button">Custom</button>
      <span class="rule-chip">VIP Tier</span>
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
        cleanClipPage,
        "--viewports",
        "tablet-landscape,mobile",
        "--json",
        "--strict-public",
      ],
      clipDir,
    );
    expect(cleanRes.code).toBe(0);
    const cleanParsed = JSON.parse(cleanRes.stdout) as { findings: { rule: string }[] };
    expect(cleanParsed.findings).toHaveLength(0);
  }, 30_000);

  test("layout/no-sibling-overlap catches overlapping mobile tab bar buttons (> 20% area) and passes clean tabs", async () => {
    const tabDir = join(tmpDir, "tab-overlap");
    mkdirSync(tabDir, { recursive: true });

    const badTabPage = join(tabDir, "bad-tabs.html");
    writeFileSync(
      badTabPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 56px; padding: 0 16px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  main { padding: 16px; }
  .tab-bar { display: flex; align-items: center; width: 320px; }
  .tab-bar button { width: 120px; height: 34px; margin-right: -45px; background: #ffffff; color: #161614; border: 1px solid #d4d0c5; border-radius: 6px; }
</style>
</head>
<body>
  <header><h1>Loyalty</h1></header>
  <main>
    <div class="tab-bar" role="tablist">
      <button type="button" role="tab">Overview</button>
      <button type="button" role="tab">Campaigns</button>
      <button type="button" role="tab">Members</button>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const badRes = await runCli(
      ["lint", "ui", badTabPage, "--viewports", "mobile", "--json", "--strict-public"],
      tabDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = JSON.parse(badRes.stdout) as {
      findings: { rule: string; message: string }[];
    };
    const overlaps = badParsed.findings.filter((f) => f.rule === "layout/no-sibling-overlap");
    expect(overlaps.length).toBeGreaterThanOrEqual(1);
    expect(overlaps.some((f) => f.message.includes('"Overview"'))).toBe(true);

    const cleanTabPage = join(tabDir, "clean-tabs.html");
    writeFileSync(
      cleanTabPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 56px; padding: 0 16px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  main { padding: 16px; }
  .tab-bar { display: flex; align-items: center; gap: 8px; }
  .tab-bar button { height: 34px; padding: 0 12px; background: #ffffff; color: #161614; border: 1px solid #d4d0c5; border-radius: 6px; }
</style>
</head>
<body>
  <header><h1>Loyalty</h1></header>
  <main>
    <div class="tab-bar" role="tablist">
      <button type="button" role="tab">Overview</button>
      <button type="button" role="tab">Campaigns</button>
      <button type="button" role="tab">Members</button>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const cleanRes = await runCli(
      ["lint", "ui", cleanTabPage, "--viewports", "mobile", "--json", "--strict-public"],
      tabDir,
    );
    expect(cleanRes.code).toBe(0);
    const cleanParsed = JSON.parse(cleanRes.stdout) as { findings: unknown[] };
    expect(cleanParsed.findings).toHaveLength(0);
  }, 30_000);

  test("generateSuggestedRules surfaces recurring layout/no-clipped-controls", () => {
    const emptyTelemetry = {
      fontFamilies: { Inter: 4 },
      fontSizesPx: { "14": 4 },
      borderRadiiPx: { "6": 2 },
      nonNeutralColors: {},
      nativeSelectCount: 0,
      rawButtonCount: 2,
      headerHeightPx: 56,
      overflowPx: 0,
      smallTapTargetCount: 0,
      sidebarDetected: false,
    };
    const rollup = buildAuditRollup([
      {
        route: "promotions",
        url: "http://example.test/promotions",
        viewport: "tablet-landscape",
        width: 1024,
        height: 768,
        screenshot: "/tmp/p.png",
        findings: [
          {
            severity: "error",
            rule: "layout/no-clipped-controls",
            file: "promotions",
            line: 0,
            message: '[tablet-landscape 1024x768] control "Custom" clipped by 24px on right',
          },
        ],
        telemetry: emptyTelemetry,
      },
      {
        route: "campaigns",
        url: "http://example.test/campaigns",
        viewport: "mobile",
        width: 390,
        height: 844,
        screenshot: "/tmp/c.png",
        findings: [
          {
            severity: "error",
            rule: "layout/no-clipped-controls",
            file: "campaigns",
            line: 0,
            message: '[mobile 390x844] control "Scope" clipped by 32px on right',
          },
        ],
        telemetry: emptyTelemetry,
      },
    ]);
    const defaultProfile = CORE_PROFILES.get("dev-utility");
    expect(defaultProfile).toBeDefined();
    if (!defaultProfile) return;
    const suggested = generateSuggestedRules(rollup, resolveBudget(defaultProfile));
    const clippedRule = suggested.find((s) => s.id === "layout/no-clipped-controls");
    expect(clippedRule).toBeDefined();
    expect(clippedRule?.severity).toBe("error");
    expect(clippedRule?.evidence).toContain("route:campaigns (mobile,tablet-landscape)");
    expect(clippedRule?.evidence).toContain("route:promotions (mobile,tablet-landscape)");
  });

  test("proto board labels and notes never overlap or exceed frame width when zoomed out", async () => {
    const tinyPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const html = renderProtoBoardHtml({
      title: "Mixed Viewport Board",
      frames: [
        {
          id: "desktop-a",
          name: "Live Production Overview (Demo Mode) + Injected Loyalty Rail",
          width: 1440,
          height: 900,
          note: "Long caption describing live production strict-CSP DOM overlay in Demo Presentation mode.",
          dataUri: tinyPng,
        },
        {
          id: "desktop-b",
          name: "/dev/proto/loyalty-hub · Desktop (1440x900)",
          width: 1440,
          height: 900,
          note: "Real React prototype inside live PlatformNav shell — 0 lint findings across 5 viewports.",
          dataUri: tinyPng,
        },
        {
          id: "tablet-a",
          name: "/dev/proto/loyalty-hub · Tablet (768x1024)",
          width: 768,
          height: 1024,
          note: "Single-row 57px tablet header with 44x44 slide-over menu trigger.",
          dataUri: tinyPng,
        },
        {
          id: "mobile-a",
          name: "/dev/proto/loyalty-hub · Mobile (390x844)",
          width: 390,
          height: 844,
          note: "Compact mobile header with responsive filter strip and horizontally scrollable table.",
          dataUri: tinyPng,
        },
      ],
    });
    const boardPath = join(tmpDir, "zoom-overlap-board.html");
    writeFileSync(boardPath, html, "utf8");

    const browser = await launchChromium();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(pathToFileURL(boardPath).href, { waitUntil: "load" });
      await page.waitForTimeout(150);

      const check = await page.evaluate(() => {
        const items = [...document.querySelectorAll(".pb-item")];
        const boxes: { id: string; kind: string; l: number; t: number; r: number; b: number }[] =
          [];
        const overflows: string[] = [];
        for (const it of items) {
          const id = it.getAttribute("data-id") ?? "";
          const frame = it.querySelector(".pb-frame")?.getBoundingClientRect();
          const head = it.querySelector(".pb-item-head")?.getBoundingClientRect();
          const noteEl = it.querySelector(".pb-note");
          const noteStyle = noteEl ? getComputedStyle(noteEl) : null;
          const note =
            noteEl && noteStyle && noteStyle.display !== "none"
              ? noteEl.getBoundingClientRect()
              : null;
          if (frame) {
            boxes.push({
              id,
              kind: "frame",
              l: frame.left,
              t: frame.top,
              r: frame.right,
              b: frame.bottom,
            });
          }
          if (head && frame) {
            boxes.push({
              id,
              kind: "head",
              l: head.left,
              t: head.top,
              r: head.right,
              b: head.bottom,
            });
            if (head.right > frame.right + 2) {
              overflows.push(`${id}:head(${Math.round(head.width)}>${Math.round(frame.width)})`);
            }
          }
          if (note && frame) {
            boxes.push({
              id,
              kind: "note",
              l: note.left,
              t: note.top,
              r: note.right,
              b: note.bottom,
            });
            if (note.right > frame.right + 2) {
              overflows.push(`${id}:note(${Math.round(note.width)}>${Math.round(frame.width)})`);
            }
          }
        }
        const overlaps: string[] = [];
        for (let i = 0; i < boxes.length; i += 1) {
          for (let j = i + 1; j < boxes.length; j += 1) {
            const a = boxes[i];
            const b = boxes[j];
            if (!a || !b || a.id === b.id) continue;
            const ix = Math.max(0, Math.min(a.r, b.r) - Math.max(a.l, b.l));
            const iy = Math.max(0, Math.min(a.b, b.b) - Math.max(a.t, b.t));
            if (ix > 1 && iy > 1) {
              overlaps.push(
                `${a.id}:${a.kind} x ${b.id}:${b.kind} (${Math.round(ix)}x${Math.round(iy)})`,
              );
            }
          }
        }
        return {
          overflows,
          overlaps,
          compact: document.querySelector(".pb-world")?.getAttribute("data-compact"),
        };
      });

      expect(check.compact).toBe("true");
      expect(check.overflows).toEqual([]);
      expect(check.overlaps).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);
});

describe("7. Audit v3: mobile-landscape, modal checks, icon calibration, route overrides, states & concurrency", () => {
  test("mobile-landscape preset (844x390) enforces mobile header cap & tap targets while keeping --viewports all at 5 presets", async () => {
    expect(parseViewportsFlag("all")).toEqual([
      "desktop",
      "laptop",
      "tablet-landscape",
      "tablet",
      "mobile",
    ]);
    expect(parseViewportsFlag("mobile,mobile-landscape")).toEqual(["mobile", "mobile-landscape"]);
    expect(parseViewportsFlag("all-extended")).toEqual([
      "desktop",
      "laptop",
      "tablet-landscape",
      "tablet",
      "mobile",
      "mobile-landscape",
    ]);

    const mlDir = join(tmpDir, "mobile-landscape");
    mkdirSync(mlDir, { recursive: true });
    const badMlPage = join(mlDir, "bad-ml.html");
    writeFileSync(
      badMlPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 80px; padding: 0 16px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  main { padding: 12px 16px; }
  main button { height: 22px; padding: 2px 10px; background: #1d4ed8; color: #ffffff; border: 0; border-radius: 4px; }
</style>
</head>
<body>
  <header><h1>Landscape App</h1></header>
  <main><button type="button">Filter</button></main>
</body>
</html>`,
      "utf8",
    );

    const badRes = await runCli(
      ["lint", "ui", badMlPage, "--viewports", "mobile-landscape", "--json", "--strict-public"],
      mlDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = JSON.parse(badRes.stdout) as {
      viewports: string[];
      findings: { rule: string }[];
    };
    expect(badParsed.viewports).toEqual(["mobile-landscape:844x390"]);
    expect(badParsed.findings.some((f) => f.rule === "mobile/header-height-cap")).toBe(true);
    expect(badParsed.findings.some((f) => f.rule === "mobile/tap-target-size")).toBe(true);

    const cleanMlPage = join(mlDir, "clean-ml.html");
    writeFileSync(
      cleanMlPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  header { height: 52px; padding: 0 16px; display: flex; align-items: center; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  main { padding: 12px 16px; }
  main button { height: 34px; padding: 4px 12px; background: #1d4ed8; color: #ffffff; border: 0; border-radius: 6px; }
</style>
</head>
<body>
  <header><h1>Landscape App</h1></header>
  <main><button type="button">Filter</button></main>
</body>
</html>`,
      "utf8",
    );

    const cleanRes = await runCli(
      ["lint", "ui", cleanMlPage, "--viewports", "mobile-landscape", "--json", "--strict-public"],
      mlDir,
    );
    expect(cleanRes.code).toBe(0);
    const cleanParsed = JSON.parse(cleanRes.stdout) as { findings: unknown[] };
    expect(cleanParsed.findings).toHaveLength(0);
  }, 30_000);

  test("layout/dialog-viewport-overflow and layout/dialog-header-close-overlap catch broken modals and pass clean scrollable ones", async () => {
    const modalDir = join(tmpDir, "modal-checks");
    mkdirSync(modalDir, { recursive: true });

    const badModal = join(modalDir, "bad-modal.html");
    writeFileSync(
      badModal,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  [role="dialog"] {
    position: fixed;
    top: 24px;
    left: 20px;
    width: 440px;
    height: 920px;
    background: #ffffff;
    border: 1px solid #d4d0c5;
    border-radius: 8px;
    padding: 16px;
  }
  [role="dialog"] h2 {
    margin: 0;
    font-size: 18px;
    width: 100%;
    height: 32px;
    line-height: 32px;
  }
  .close-btn {
    position: absolute;
    top: 16px;
    left: 20px;
    width: 32px;
    height: 32px;
    background: #ffffff;
    color: #161614;
    border: 1px solid #d4d0c5;
    border-radius: 6px;
  }
  .dialog-footer {
    position: absolute;
    bottom: 16px;
    left: 16px;
  }
  .dialog-footer button {
    height: 34px;
    padding: 4px 12px;
    background: #1d4ed8;
    color: #ffffff;
    border: 0;
    border-radius: 6px;
  }
</style>
</head>
<body>
  <div role="dialog" aria-modal="true">
    <h2>Create Promotion Campaign</h2>
    <button type="button" class="close-btn" aria-label="Close dialog">×</button>
    <p>Form fields here.</p>
    <footer class="dialog-footer"><button type="submit">Save</button></footer>
  </div>
</body>
</html>`,
      "utf8",
    );

    const badRes = await runCli(
      ["lint", "ui", badModal, "--viewports", "mobile", "--json", "--strict-public"],
      modalDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = JSON.parse(badRes.stdout) as {
      findings: { rule: string; fix_hint?: string }[];
    };
    const overflowFinding = badParsed.findings.find(
      (f) => f.rule === "layout/dialog-viewport-overflow",
    );
    const overlapFinding = badParsed.findings.find(
      (f) => f.rule === "layout/dialog-header-close-overlap",
    );
    expect(overflowFinding).toBeDefined();
    expect(overflowFinding?.fix_hint).toBeTruthy();
    expect(overlapFinding).toBeDefined();
    expect(overlapFinding?.fix_hint).toBeTruthy();

    // Clean scrollable modal: fits inside viewport height with internal overflow-y: auto and flex header
    const cleanModal = join(modalDir, "clean-modal.html");
    writeFileSync(
      cleanModal,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  [role="dialog"] {
    position: fixed;
    top: 16px;
    left: 16px;
    width: calc(100vw - 32px);
    max-height: calc(100vh - 32px);
    background: #ffffff;
    border: 1px solid #d4d0c5;
    border-radius: 8px;
    display: flex;
    flex-direction: column;
  }
  .dlg-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px;
    border-bottom: 1px solid #e5e7eb;
  }
  .dlg-head h2 { margin: 0; font-size: 18px; }
  .dlg-head button {
    width: 32px;
    height: 32px;
    background: #ffffff;
    color: #161614;
    border: 1px solid #d4d0c5;
    border-radius: 6px;
  }
  .dlg-body {
    overflow-y: auto;
    padding: 16px;
    flex: 1;
  }
  .tall-form { height: 1100px; }
  .dlg-foot {
    padding: 12px 16px;
    border-top: 1px solid #e5e7eb;
  }
  .dlg-foot button {
    height: 34px;
    padding: 4px 12px;
    background: #1d4ed8;
    color: #ffffff;
    border: 0;
    border-radius: 6px;
  }
</style>
</head>
<body>
  <div role="dialog" aria-modal="true">
    <div class="dlg-head">
      <h2>Create Promotion</h2>
      <button type="button" aria-label="Close dialog">×</button>
    </div>
    <div class="dlg-body"><div class="tall-form">Scrollable form body</div></div>
    <footer class="dlg-foot"><button type="submit">Save</button></footer>
  </div>
</body>
</html>`,
      "utf8",
    );

    const cleanRes = await runCli(
      ["lint", "ui", cleanModal, "--viewports", "mobile", "--json", "--strict-public"],
      modalDir,
    );
    expect(cleanRes.code).toBe(0);
    const cleanParsed = JSON.parse(cleanRes.stdout) as { findings: unknown[] };
    expect(cleanParsed.findings).toHaveLength(0);
  }, 30_000);

  test("layout/sibling-button-ratio ignores text CTA + compact square icon button but catches unequal text button pairs", async () => {
    const btnDir = join(tmpDir, "sibling-btn-cal");
    mkdirSync(btnDir, { recursive: true });

    const iconPairPage = join(btnDir, "icon-pair.html");
    writeFileSync(
      iconPairPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; padding: 20px; }
  .row { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
  .cta { width: 180px; height: 36px; background: #1d4ed8; color: #ffffff; border: 0; border-radius: 6px; }
  .icon-btn { width: 34px; height: 34px; background: #ffffff; color: #161614; border: 1px solid #d4d0c5; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; }
</style>
</head>
<body>
  <main>
    <div class="row">
      <button type="button" class="cta">Log touchpoint</button>
      <button type="button" class="icon-btn" aria-label="Help">?</button>
    </div>
    <div class="row">
      <button type="button" class="cta">Export report</button>
      <button type="button" class="icon-btn" aria-label="More options"><svg width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="2" fill="currentColor"/></svg></button>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const iconRes = await runCli(
      ["lint", "ui", iconPairPage, "--viewports", "desktop", "--json", "--strict-public"],
      btnDir,
    );
    expect(iconRes.code).toBe(0);
    const iconParsed = JSON.parse(iconRes.stdout) as { findings: { rule: string }[] };
    expect(iconParsed.findings.some((f) => f.rule === "layout/sibling-button-ratio")).toBe(false);

    const unequalTextPage = join(btnDir, "unequal-text.html");
    writeFileSync(
      unequalTextPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; padding: 20px; }
  .row { display: flex; align-items: center; gap: 8px; }
  .wide { width: 220px; height: 36px; background: #1d4ed8; color: #ffffff; border: 0; border-radius: 6px; }
  .narrow { width: 60px; height: 36px; background: #ffffff; color: #161614; border: 1px solid #d4d0c5; border-radius: 6px; }
</style>
</head>
<body>
  <main>
    <div class="row">
      <button type="button" class="wide">Approve</button>
      <button type="button" class="narrow">Deny</button>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const unequalRes = await runCli(
      ["lint", "ui", unequalTextPage, "--viewports", "desktop", "--json", "--strict-public"],
      btnDir,
    );
    expect(unequalRes.code).toBe(1);
    const unequalParsed = JSON.parse(unequalRes.stdout) as { findings: { rule: string }[] };
    expect(unequalParsed.findings.some((f) => f.rule === "layout/sibling-button-ratio")).toBe(true);
  }, 30_000);

  test(".design/config.toml [[route_overrides]] applies profile and ignore_rules in both lintUi and runAudit", async () => {
    const ovDir = join(tmpDir, "route-overrides");
    mkdirSync(join(ovDir, ".design"), { recursive: true });
    mkdirSync(join(ovDir, "marketing"), { recursive: true });
    mkdirSync(join(ovDir, "app"), { recursive: true });

    writeFileSync(
      join(ovDir, ".design", "config.toml"),
      `profile = "dev-utility"

[[route_overrides]]
pattern = "**/marketing/*"
profile = "readme-editorial"
ignore_rules = ["eyebrow"]
reason = "Editorial marketing landing pages allow large display headlines and kicker labels"
`,
      "utf8",
    );

    // Marketing page has 48px display headline (fails dev-utility 28px cap, passes readme-editorial 72px cap)
    // and an eyebrow (ignored by route_overrides).
    const marketingPage = join(ovDir, "marketing", "launch.html");
    writeFileSync(
      marketingPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; padding: 24px; }
  .eyebrow { text-transform: uppercase; letter-spacing: 1.5px; font-size: 11px; }
  h1 { font-size: 48px; margin: 8px 0; }
</style>
</head>
<body>
  <main>
    <div class="eyebrow">NEW RELEASE</div>
    <h1>Big Editorial Headline</h1>
  </main>
</body>
</html>`,
      "utf8",
    );

    // App page has the same eyebrow and 48px heading, but does NOT match **/marketing/* so it fails.
    const appPage = join(ovDir, "app", "dashboard.html");
    writeFileSync(
      appPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; padding: 24px; }
  .eyebrow { text-transform: uppercase; letter-spacing: 1.5px; font-size: 11px; }
  h1 { font-size: 48px; margin: 8px 0; }
</style>
</head>
<body>
  <main>
    <div class="eyebrow">APP SECTION</div>
    <h1>Oversized App Title</h1>
  </main>
</body>
</html>`,
      "utf8",
    );

    // 1. design lint ui on marketing page uses readme-editorial + ignores eyebrow -> 0 findings
    const mktLint = await runCli(
      ["lint", "ui", marketingPage, "--viewports", "desktop", "--json", "--strict-public"],
      ovDir,
    );
    expect(mktLint.code).toBe(0);
    const mktParsed = JSON.parse(mktLint.stdout) as { profile: string; findings: unknown[] };
    expect(mktParsed.profile).toBe("readme-editorial");
    expect(mktParsed.findings).toHaveLength(0);

    // 2. design lint ui on app page uses dev-utility -> fails both eyebrow and utility/max-font-size
    const appLint = await runCli(
      ["lint", "ui", appPage, "--viewports", "desktop", "--json", "--strict-public"],
      ovDir,
    );
    expect(appLint.code).toBe(1);
    const appParsed = JSON.parse(appLint.stdout) as {
      profile: string;
      findings: { rule: string }[];
    };
    expect(appParsed.profile).toBe("dev-utility");
    expect(appParsed.findings.some((f) => f.rule === "eyebrow")).toBe(true);
    expect(appParsed.findings.some((f) => f.rule === "utility/max-font-size")).toBe(true);

    // 3. design audit applies route_overrides and per-route ignore_rules
    const manifestPath = join(ovDir, "audit.toml");
    writeFileSync(
      manifestPath,
      `out_dir = "out"
viewports = ["desktop"]
wait_ms = 20

[[routes]]
name = "marketing"
url = "marketing/launch.html"

[[routes]]
name = "app"
url = "app/dashboard.html"
ignore_rules = ["eyebrow"]
`,
      "utf8",
    );

    const auditRes = await runCli(["audit", manifestPath, "--json", "--strict-public"], ovDir);
    expect(auditRes.code).toBe(0);
    const auditParsed = JSON.parse(auditRes.stdout) as {
      runs: {
        route: string;
        profile?: string;
        ignored_rules?: string[];
        findings: { rule: string }[];
      }[];
    };
    expect(auditParsed.runs).toHaveLength(2);
    const mktRun = auditParsed.runs[0];
    const appRun = auditParsed.runs[1];
    expect(mktRun?.profile).toBe("readme-editorial");
    expect(mktRun?.ignored_rules).toEqual(["eyebrow"]);
    expect(mktRun?.findings).toHaveLength(0);

    expect(appRun?.profile).toBe("dev-utility");
    expect(appRun?.ignored_rules).toEqual(["eyebrow"]);
    expect(appRun?.findings.some((f) => f.rule === "eyebrow")).toBe(false);
    expect(appRun?.findings.some((f) => f.rule === "utility/max-font-size")).toBe(true);
  }, 30_000);

  test("design audit executes route actions, [[routes.states]], dark theme, modal capture, and --concurrency 2 with deterministic order", async () => {
    const stateDir = join(tmpDir, "audit-states");
    mkdirSync(stateDir, { recursive: true });

    const interactivePage = join(stateDir, "app.html");
    writeFileSync(
      interactivePage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  html.dark body { background: #111827; color: #f9fafb; }
  header { height: 52px; padding: 0 16px; display: flex; align-items: center; gap: 12px; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 18px; }
  main { padding: 16px; }
  button { height: 34px; padding: 4px 12px; background: #1d4ed8; color: #ffffff; border: 0; border-radius: 6px; cursor: pointer; }
  .panel { margin-top: 12px; padding: 12px; border: 1px solid #d4d0c5; border-radius: 6px; }
  .hidden { display: none; }
  .eyebrow { text-transform: uppercase; letter-spacing: 1.5px; font-size: 11px; }
  [role="dialog"] {
    position: fixed;
    top: 20px;
    left: 20px;
    width: 1600px;
    height: 300px;
    background: #ffffff;
    color: #161614;
    border: 1px solid #d4d0c5;
    padding: 16px;
  }
</style>
</head>
<body>
  <header>
    <h1>Interactive CRM</h1>
    <button type="button" role="tab" id="tab-activity">Activity</button>
    <button type="button" id="open-modal-btn">Open Modal</button>
  </header>
  <main>
    <div id="default-panel" class="panel">Default overview</div>
    <div id="activity-panel" class="panel hidden">
      <div class="eyebrow">ACTIVITY TAB</div>
      <p>Recent activity loaded.</p>
    </div>
    <div id="dark-indicator" class="panel"></div>
  </main>
  <div id="demo-modal" role="dialog" class="hidden">
    <h2>Wide Modal</h2>
    <p>This modal intentionally overflows viewport width.</p>
  </div>
  <script>
    document.getElementById("tab-activity").addEventListener("click", () => {
      document.getElementById("default-panel").classList.add("hidden");
      document.getElementById("activity-panel").classList.remove("hidden");
    });
    document.getElementById("open-modal-btn").addEventListener("click", () => {
      document.getElementById("demo-modal").classList.remove("hidden");
    });
  </script>
</body>
</html>`,
      "utf8",
    );

    const manifestPath = join(stateDir, "audit.toml");
    writeFileSync(
      manifestPath,
      `out_dir = "out"
viewports = ["desktop", "mobile"]
wait_ms = 20

[[routes]]
name = "crm"
url = "app.html"

  [[routes.states]]
  name = "activity-tab"
  viewports = ["desktop"]
  actions = [
    { kind = "click", role = "tab", name = "Activity" },
    { kind = "click", selector = "#missing-optional-btn", optional = true },
  ]

  [[routes.states]]
  name = "modal-open"
  viewports = ["desktop"]
  actions = [
    { kind = "click", text = "Open Modal" },
    { kind = "wait_selector", selector = "#demo-modal" },
  ]

  [[routes.states]]
  name = "dark-mode"
  viewports = ["desktop"]
  actions = [
    { kind = "theme", mode = "dark" },
    { kind = "evaluate", script = "document.getElementById('dark-indicator').textContent = document.documentElement.classList.contains('dark') ? 'DARK_ACTIVE' : 'LIGHT'" },
  ]

  [[routes.states]]
  name = "missing-required"
  viewports = ["desktop"]
  actions = [
    { kind = "click", selector = "#does-not-exist" },
  ]
`,
      "utf8",
    );

    const auditCmd = parseArgs(["audit", manifestPath, "--concurrency", "2", "--json"]);
    expect(auditCmd.kind).toBe("audit");
    if (auditCmd.kind === "audit") {
      expect(auditCmd.concurrency).toBe(2);
    }

    const res = await runCli(
      ["audit", manifestPath, "--concurrency", "2", "--json", "--strict-public"],
      stateDir,
    );
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      runs: {
        route: string;
        viewport: string;
        screenshot: string;
        findings: { rule: string; message: string }[];
      }[];
    };

    // Deterministic manifest declaration order:
    // default (desktop, mobile) + 4 states (each desktop) = 6 runs
    expect(parsed.runs.map((r) => `${r.route}@${r.viewport}`)).toEqual([
      "crm@desktop",
      "crm@mobile",
      "crm/activity-tab@desktop",
      "crm/modal-open@desktop",
      "crm/dark-mode@desktop",
      "crm/missing-required@desktop",
    ]);

    for (const run of parsed.runs) {
      expect(existsSync(run.screenshot)).toBe(true);
    }

    const defaultDesktop = parsed.runs[0];
    const activityRun = parsed.runs[2];
    const modalRun = parsed.runs[3];
    const darkRun = parsed.runs[4];
    const missingRun = parsed.runs[5];

    expect(defaultDesktop?.findings).toHaveLength(0);
    // Activity tab revealed the .eyebrow element and skipped optional missing click without error
    expect(activityRun?.screenshot.endsWith("crm--activity-tab-desktop.png")).toBe(true);
    expect(activityRun?.findings.some((f) => f.rule === "eyebrow")).toBe(true);
    expect(activityRun?.findings.some((f) => f.rule === "audit/action-failed")).toBe(false);

    // Modal state opened #demo-modal and triggered layout/dialog-viewport-overflow
    expect(modalRun?.screenshot.endsWith("crm--modal-open-desktop.png")).toBe(true);
    expect(modalRun?.findings.some((f) => f.rule === "layout/dialog-viewport-overflow")).toBe(true);

    // Dark mode ran cleanly with 0 findings
    expect(darkRun?.screenshot.endsWith("crm--dark-mode-desktop.png")).toBe(true);
    expect(darkRun?.findings).toHaveLength(0);

    // Required missing click emitted audit/action-failed without crashing the audit run
    expect(missingRun?.findings.some((f) => f.rule === "audit/action-failed")).toBe(true);
  }, 45_000);

  test("calibrates combobox + save sibling ratio and gradient-button contrast without false positives", async () => {
    const calDir = join(tmpDir, "cal-v3");
    mkdirSync(calDir, { recursive: true });
    const pagePath = join(calDir, "combobox-and-gradient.html");
    writeFileSync(
      pagePath,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #f4f5f7; color: #1f2430; font-size: 14px; }
  main { padding: 24px; display: flex; flex-direction: column; gap: 16px; }
  .row { display: flex; align-items: center; gap: 12px; }
  button[role="combobox"] { width: 420px; height: 38px; background: #ffffff; color: #1f2430; border: 1px solid #c6ccda; border-radius: 6px; text-align: left; padding: 0 12px; }
  .save-btn { width: 64px; height: 38px; background: #2c3548; color: #ffffff; border: 0; border-radius: 6px; }
  .grad-btn { width: 120px; height: 38px; background-image: linear-gradient(135deg, #1d4ed8, #1e293b); background-color: transparent; color: #ffffff; border: 0; border-radius: 8px; }
</style>
</head>
<body>
  <main>
    <div class="row">
      <button type="button" role="combobox" aria-haspopup="listbox">Admin</button>
      <button type="button" class="save-btn">Save</button>
    </div>
    <div>
      <button type="button" class="grad-btn">Sign out</button>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const res = await runCli(
      ["lint", "ui", pagePath, "--viewports", "desktop", "--json", "--strict-public"],
      calDir,
    );
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as { findings: { rule: string }[] };
    expect(parsed.findings.some((f) => f.rule === "layout/sibling-button-ratio")).toBe(false);
    expect(parsed.findings.some((f) => f.rule === "wcag/text-contrast")).toBe(false);
  }, 30_000);

  test("ignores aria-hidden 1x1px Radix bubble select in nativeSelectCount and mobile/tap-target-size", async () => {
    const calDir = join(tmpDir, "cal-radix-select");
    mkdirSync(calDir, { recursive: true });
    const pagePath = join(calDir, "radix-form-select.html");
    writeFileSync(
      pagePath,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #161614; font-size: 14px; }
  main { padding: 16px; }
  button[role="combobox"] { width: 100%; height: 40px; background: #ffffff; color: #161614; border: 1px solid #cbd5e1; border-radius: 8px; text-align: left; padding: 0 12px; }
  .sr-select { position: absolute; border: 0; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; }
</style>
</head>
<body>
  <main>
    <form>
      <button type="button" role="combobox" aria-haspopup="listbox">Weekly</button>
      <select aria-hidden="true" tabindex="-1" class="sr-select">
        <option value="weekly">Weekly</option>
      </select>
    </form>
  </main>
</body>
</html>`,
      "utf8",
    );

    const manifestPath = join(calDir, "audit.toml");
    writeFileSync(
      manifestPath,
      `out_dir = "out"
viewports = ["mobile"]
wait_ms = 50

[[routes]]
name = "radix-form"
url = "radix-form-select.html"
`,
      "utf8",
    );

    const res = await runCli(["audit", manifestPath, "--json", "--strict-public"], calDir);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      runs: {
        findings: { rule: string }[];
        telemetry: { nativeSelectCount: number };
      }[];
    };
    const run = parsed.runs[0];
    expect(run?.telemetry.nativeSelectCount).toBe(0);
    expect(run?.findings.some((f) => f.rule === "mobile/tap-target-size")).toBe(false);
  }, 30_000);

  test("layout/no-filter-pileup flags multi-row stacked filter bars and passes single-row Filters trigger", async () => {
    const fpDir = join(tmpDir, "filter-pileup");
    mkdirSync(fpDir, { recursive: true });

    const badPage = join(fpDir, "stacked-filters.html");
    writeFileSync(
      badPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #f4f5f7; color: #1f2430; font-size: 14px; }
  main { padding: 16px; }
  .filters { display: flex; flex-wrap: wrap; gap: 8px; }
  .pill { height: 36px; padding: 0 12px; border-radius: 999px; border: 1px solid #c6ccda; background: #ffffff; color: #1f2430; }
</style>
</head>
<body>
  <main>
    <div class="filters">
      <button type="button" class="pill">All</button>
      <button type="button" class="pill">Active</button>
      <button type="button" class="pill">Deploying</button>
      <button type="button" class="pill">Pilot</button>
      <button type="button" class="pill">Onboarding</button>
      <button type="button" class="pill">Expansion (18)</button>
      <button type="button" role="combobox" class="pill">Owner: All</button>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const goodPage = join(fpDir, "single-row-filters.html");
    writeFileSync(
      goodPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #f4f5f7; color: #1f2430; font-size: 14px; }
  main { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
  .filters { display: flex; align-items: center; gap: 8px; }
  .btn { height: 36px; padding: 0 12px; border-radius: 8px; border: 1px solid #c6ccda; background: #ffffff; color: #1f2430; }
  .stack { display: flex; flex-direction: column; gap: 8px; }
  .stack button { width: 100%; height: 40px; border-radius: 8px; border: 1px solid #c6ccda; background: #ffffff; color: #1f2430; text-align: left; padding: 0 12px; }
</style>
</head>
<body>
  <main>
    <div class="filters">
      <button type="button" class="btn">Filters (2)</button>
      <button type="button" class="btn">Search</button>
    </div>
    <div class="stack">
      <button type="button">Account settings</button>
      <button type="button">Billing plan</button>
      <button type="button">Notifications</button>
      <button type="button">Security</button>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const badRes = await runCli(
      ["lint", "ui", badPage, "--viewports", "mobile", "--json", "--strict-public"],
      fpDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = JSON.parse(badRes.stdout) as { findings: { rule: string }[] };
    expect(badParsed.findings.some((f) => f.rule === "layout/no-filter-pileup")).toBe(true);

    const goodRes = await runCli(
      ["lint", "ui", goodPage, "--viewports", "mobile", "--json", "--strict-public"],
      fpDir,
    );
    expect(goodRes.code).toBe(0);
    const goodParsed = JSON.parse(goodRes.stdout) as { findings: { rule: string }[] };
    expect(goodParsed.findings.some((f) => f.rule === "layout/no-filter-pileup")).toBe(false);

    // Step card containing 2 action buttons + 6 Radix role="checkbox" items is not a filter pileup
    const checklistCardPage = join(fpDir, "checklist-card.html");
    writeFileSync(
      checklistCardPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #f4f5f7; color: #1f2430; font-size: 14px; }
  main { padding: 16px; }
  .tile { width: 620px; padding: 12px 16px; border: 1px solid #c6ccda; border-radius: 10px; background: #ffffff; }
  .head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
  .actions { display: flex; gap: 8px; }
  .actions button { height: 32px; padding: 0 12px; border-radius: 6px; border: 1px solid #c6ccda; background: #ffffff; color: #1f2430; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px 14px; }
  .chip { display: inline-flex; align-items: center; gap: 6px; }
  button[role="checkbox"] { width: 24px; height: 24px; border: 1px solid #c6ccda; border-radius: 5px; background: #ffffff; color: #1f2430; }
</style>
</head>
<body>
  <main>
    <div class="tile" role="group" aria-label="Onboarding form">
      <div class="head">
        <span>Onboarding form</span>
        <div class="actions">
          <button type="button">Skip workbook</button>
          <button type="button">Send form</button>
        </div>
      </div>
      <div class="chips">
        <div class="chip"><button type="button" role="checkbox" aria-checked="false" disabled>F</button><span>Sent</span></div>
        <div class="chip"><button type="button" role="checkbox" aria-checked="false" disabled>F</button><span>Opened</span></div>
        <div class="chip"><button type="button" role="checkbox" aria-checked="false" disabled>F</button><span>Parts complete</span></div>
        <div class="chip"><button type="button" role="checkbox" aria-checked="false" disabled>F</button><span>Submitted</span></div>
        <div class="chip"><button type="button" role="checkbox" aria-checked="false" disabled>F</button><span>Transferred</span></div>
        <div class="chip"><button type="button" role="checkbox" aria-checked="false" disabled>F</button><span>Onboarding call</span></div>
      </div>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );
    const checklistRes = await runCli(
      ["lint", "ui", checklistCardPage, "--viewports", "desktop", "--json", "--strict-public"],
      fpDir,
    );
    expect(checklistRes.code).toBe(0);
    const checklistParsed = JSON.parse(checklistRes.stdout) as { findings: { rule: string }[] };
    expect(checklistParsed.findings.some((f) => f.rule === "layout/no-filter-pileup")).toBe(false);
  }, 30_000);

  test("layout/no-desktop-table-overflow flags wide desktop/tablet tables pushed offscreen and passes responsive tables", async () => {
    const tblDir = join(tmpDir, "table-overflow");
    mkdirSync(tblDir, { recursive: true });

    const badPage = join(tblDir, "wide-table.html");
    writeFileSync(
      badPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #f4f5f7; color: #1f2430; font-size: 14px; }
  main { padding: 16px; }
  .scroll { overflow-x: auto; background: #ffffff; border: 1px solid #c6ccda; border-radius: 8px; }
  table { width: 100%; min-width: 1420px; border-collapse: collapse; }
  th, td { padding: 10px 12px; text-align: left; border-bottom: 1px solid #e2e8f0; }
</style>
</head>
<body>
  <main>
    <div class="scroll">
      <table>
        <thead><tr><th>Campaign</th><th>Status</th><th>Audience</th><th>Sent</th><th>Opens</th><th>Clicks</th></tr></thead>
        <tbody><tr><td>Spring Promo</td><td>Sent</td><td>All Stores</td><td>42</td><td>55%</td><td>12%</td></tr></tbody>
      </table>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const goodPage = join(tblDir, "fit-table.html");
    writeFileSync(
      goodPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #f4f5f7; color: #1f2430; font-size: 14px; }
  main { padding: 16px; }
  .scroll { overflow-x: auto; background: #ffffff; border: 1px solid #c6ccda; border-radius: 8px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: 10px 12px; text-align: left; border-bottom: 1px solid #e2e8f0; }
</style>
</head>
<body>
  <main>
    <div class="scroll">
      <table>
        <thead><tr><th>Campaign</th><th>Status</th><th>Sent</th><th>Opens</th><th>Clicks</th></tr></thead>
        <tbody><tr><td>Spring Promo</td><td>Sent</td><td>42</td><td>55%</td><td>12%</td></tr></tbody>
      </table>
    </div>
  </main>
</body>
</html>`,
      "utf8",
    );

    const badLaptop = await runCli(
      ["lint", "ui", badPage, "--viewports", "laptop,tablet", "--json", "--strict-public"],
      tblDir,
    );
    expect(badLaptop.code).toBe(1);
    const badParsed = JSON.parse(badLaptop.stdout) as { findings: { rule: string }[] };
    expect(
      badParsed.findings.filter((f) => f.rule === "layout/no-desktop-table-overflow"),
    ).toHaveLength(2);

    const goodLaptop = await runCli(
      ["lint", "ui", goodPage, "--viewports", "laptop,tablet", "--json", "--strict-public"],
      tblDir,
    );
    expect(goodLaptop.code).toBe(0);
    const goodParsed = JSON.parse(goodLaptop.stdout) as { findings: { rule: string }[] };
    expect(goodParsed.findings.some((f) => f.rule === "layout/no-desktop-table-overflow")).toBe(
      false,
    );
  }, 30_000);

  test("mobile/above-the-fold-chrome flags tall stacked mobile headers pushing content down and passes compact headers", async () => {
    const mobDir = join(tmpDir, "mobile-chrome");
    mkdirSync(mobDir, { recursive: true });

    const badPage = join(mobDir, "bloated-mobile.html");
    writeFileSync(
      badPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #f4f5f7; color: #1f2430; font-size: 14px; }
  header { height: 56px; padding: 0 16px; display: flex; align-items: center; background: #ffffff; border-bottom: 1px solid #c6ccda; }
  main { padding: 16px; display: flex; flex-direction: column; gap: 16px; }
  .tenant-box { height: 84px; background: #ffffff; border: 1px solid #c6ccda; border-radius: 8px; padding: 12px; }
  .title-block h1 { margin: 0; font-size: 28px; line-height: 34px; width: 220px; }
  .title-block p { margin: 6px 0 0; color: #5f667a; }
  .actions { height: 96px; background: #ffffff; border: 1px solid #c6ccda; border-radius: 8px; padding: 12px; }
  table { width: 100%; background: #ffffff; border-collapse: collapse; }
  td { padding: 18px 12px; border-bottom: 1px solid #e2e8f0; }
</style>
</head>
<body>
  <header><strong>Acme Ops</strong></header>
  <main>
    <div class="tenant-box">Tenant: Northside Fleet</div>
    <div class="title-block">
      <h1>New Camera Review</h1>
      <p>Dense grid entry for camera review observations across multi-store sites.</p>
    </div>
    <div class="actions"><button type="button" style="height:36px">Save</button></div>
    <table>
      <tbody>
        <tr><td>Row 1</td></tr><tr><td>Row 2</td></tr><tr><td>Row 3</td></tr>
        <tr><td>Row 4</td></tr><tr><td>Row 5</td></tr><tr><td>Row 6</td></tr>
        <tr><td>Row 7</td></tr><tr><td>Row 8</td></tr><tr><td>Row 9</td></tr>
        <tr><td>Row 10</td></tr><tr><td>Row 11</td></tr><tr><td>Row 12</td></tr>
      </tbody>
    </table>
  </main>
</body>
</html>`,
      "utf8",
    );

    const goodPage = join(mobDir, "compact-mobile.html");
    writeFileSync(
      goodPage,
      `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #f4f5f7; color: #1f2430; font-size: 14px; }
  header { height: 56px; padding: 0 16px; display: flex; align-items: center; background: #ffffff; border-bottom: 1px solid #c6ccda; }
  main { padding: 12px 16px; display: flex; flex-direction: column; gap: 10px; }
  .title-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .title-row h1 { margin: 0; font-size: 18px; line-height: 24px; }
  table { width: 100%; background: #ffffff; border-collapse: collapse; }
  td { padding: 18px 12px; border-bottom: 1px solid #e2e8f0; }
</style>
</head>
<body>
  <header><strong>Acme Ops</strong></header>
  <main>
    <div class="title-row">
      <h1>New Camera Review</h1>
      <button type="button" style="height:36px;padding:0 12px;background:#2c3548;color:#ffffff;border:0;border-radius:6px">Submit</button>
    </div>
    <table>
      <tbody>
        <tr><td>Row 1</td></tr><tr><td>Row 2</td></tr><tr><td>Row 3</td></tr>
        <tr><td>Row 4</td></tr><tr><td>Row 5</td></tr><tr><td>Row 6</td></tr>
        <tr><td>Row 7</td></tr><tr><td>Row 8</td></tr><tr><td>Row 9</td></tr>
        <tr><td>Row 10</td></tr><tr><td>Row 11</td></tr><tr><td>Row 12</td></tr>
      </tbody>
    </table>
  </main>
</body>
</html>`,
      "utf8",
    );

    const badRes = await runCli(
      ["lint", "ui", badPage, "--viewports", "mobile", "--json", "--strict-public"],
      mobDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = JSON.parse(badRes.stdout) as { findings: { rule: string }[] };
    expect(badParsed.findings.some((f) => f.rule === "mobile/above-the-fold-chrome")).toBe(true);

    const goodRes = await runCli(
      ["lint", "ui", goodPage, "--viewports", "mobile", "--json", "--strict-public"],
      mobDir,
    );
    expect(goodRes.code).toBe(0);
    const goodParsed = JSON.parse(goodRes.stdout) as { findings: { rule: string }[] };
    expect(goodParsed.findings.some((f) => f.rule === "mobile/above-the-fold-chrome")).toBe(false);
  }, 30_000);
});
