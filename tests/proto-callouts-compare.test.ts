import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { launchChromium } from "../src/browser.ts";
import { CALLOUT_RAIL_WIDTH, type ProtoResult } from "../src/proto.ts";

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
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

let tmpDir = "";

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "design-proto-callouts-compare-"));
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("5x: design proto [[frames.callouts]] + Folio-safe compare switcher/lightbox", () => {
  test("auto-anchors callouts via selector boundingBox, lints pure UI before compositing, emits pure + annotated PNGs, and toggles [A] in board.html", async () => {
    const dir = join(tmpDir, "callout-success");
    const htmlPath = join(dir, "clean-ui.html");
    const manifestPath = join(dir, "proto.toml");
    const outDir = join(dir, "out");

    const cleanHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Clean UI Fixture</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 ui-sans-serif, system-ui, sans-serif; background: #ffffff; color: #16181d; }
  header { height: 56px; padding: 0 24px; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid #e3e5e9; }
  h1 { margin: 0; font-size: 16px; font-weight: 600; }
  main { display: grid; grid-template-columns: 320px 1fr 280px; gap: 16px; padding: 20px 24px; }
  .panel { border: 1px solid #e3e5e9; border-radius: 6px; padding: 14px; background: #f7f7f8; }
  .panel h2 { margin: 0 0 8px; font-size: 14px; }
  .btn { display: inline-flex; align-items: center; padding: 6px 12px; border: 1px solid #cbd5e1; border-radius: 6px; background: #ffffff; color: #16181d; font-size: 13px; }
</style>
</head>
<body>
<header>
  <h1>Control Center</h1>
  <button type="button" class="btn" id="hdr-action">Refresh</button>
</header>
<main>
  <section class="panel" id="queue-panel">
    <h2>Review Queue</h2>
    <p>Store 2422 · Bay 1 · Delayed 1:00:18</p>
  </section>
  <section class="panel" id="center-panel">
    <h2>Bay Inspection</h2>
    <p>Live bay snapshot and service timeline.</p>
  </section>
  <aside class="panel" id="right-panel">
    <h2>Live Timer</h2>
    <button type="button" class="btn" id="demote-btn">Move store to Supervised</button>
  </aside>
</main>
</body>
</html>`;

    await Bun.write(htmlPath, cleanHtml);

    const manifest = `title = "Callout Auto-Anchor Test"
out_dir = "out"
board = true

[[frames]]
id = "after-state"
name = "Control Center · After"
url = "clean-ui.html"
width = 1440
height = 900
note = "Pure UI frame with external left/right callout rails."

[[frames.callouts]]
selector = "#queue-panel"
side = "auto"
kind = "removed"
title = "Queue drops to exceptions"
body = "Only long-running or low-confidence bays remain in Fix now."

[[frames.callouts]]
selector = "#demote-btn"
side = "auto"
kind = "added"
title = "Move store to Supervised"
body = "One native button under Take offline to demote a store."

[[frames.callouts]]
selector = "#nonexistent-selector"
x = 1200
y = 420
side = "right"
kind = "kept"
title = "Fallback coordinate anchor"
body = "Uses fallback x/y when optional selector is absent."
`;
    await Bun.write(manifestPath, manifest);

    // Notice we do NOT pass --lint: frames with callouts must auto-lint pure UI before compositing!
    const res = await runCli(["proto", manifestPath, "--json", "--strict-public"], dir);
    expect(res.code).toBe(0);

    const payload = JSON.parse(res.stdout) as ProtoResult;
    expect(payload.lint_ran).toBe(true);
    expect(payload.frames.length).toBe(1);

    const frame = payload.frames[0];
    expect(frame).toBeDefined();
    if (!frame) return;

    expect(frame.findings.filter((f) => f.severity === "error")).toHaveLength(0);
    expect(existsSync(frame.png)).toBe(true);
    expect(frame.annotated_png).not.toBeNull();
    expect(frame.annotated_png && existsSync(frame.annotated_png)).toBe(true);

    // Pure UI PNG is 1440x900 @ 2x = 2880x1800
    const pureDims = readPngDimensions(frame.png);
    expect(pureDims.width).toBe(1440 * 2);
    expect(pureDims.height).toBe(900 * 2);

    // Annotated PNG has both left and right rails: (1440 + 2 * 310) * 2 = 4120x1800
    const expectedTotalW = 1440 + CALLOUT_RAIL_WIDTH * 2;
    expect(frame.annotated_width).toBe(expectedTotalW);
    if (frame.annotated_png) {
      const annDims = readPngDimensions(frame.annotated_png);
      expect(annDims.width).toBe(expectedTotalW * 2);
      expect(annDims.height).toBe(900 * 2);
    }

    // Verify auto-anchoring results
    expect(frame.callouts).toHaveLength(3);
    const c1 = frame.callouts.find((c) => c.num === 1);
    const c2 = frame.callouts.find((c) => c.num === 2);
    const c3 = frame.callouts.find((c) => c.num === 3);
    expect(c1?.anchored_by).toBe("selector");
    expect(c1?.side).toBe("left");
    expect(c2?.anchored_by).toBe("selector");
    expect(c2?.side).toBe("right");
    expect(c3?.anchored_by).toBe("fallback");
    expect(c3?.side).toBe("right");

    // Verify [A] key toggles annotations in board.html in a real browser
    expect(payload.board_html).not.toBeNull();
    const browser = await launchChromium();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      await page.goto(pathToFileURL(payload.board_html ?? join(outDir, "board.html")).href, {
        waitUntil: "load",
      });

      const initialState = await page.evaluate(() => ({
        ann: document.querySelector(".pb-world")?.getAttribute("data-annotations"),
        w: Number(document.querySelector(".pb-frame img")?.getAttribute("width")),
      }));
      expect(initialState.ann).toBe("on");
      expect(initialState.w).toBe(expectedTotalW);

      await page.keyboard.press("a");
      const toggledOff = await page.evaluate(() => ({
        ann: document.querySelector(".pb-world")?.getAttribute("data-annotations"),
        w: Number(document.querySelector(".pb-frame img")?.getAttribute("width")),
      }));
      expect(toggledOff.ann).toBe("off");
      expect(toggledOff.w).toBe(1440);

      await page.keyboard.press("A");
      const toggledOn = await page.evaluate(() => ({
        ann: document.querySelector(".pb-world")?.getAttribute("data-annotations"),
        w: Number(document.querySelector(".pb-frame img")?.getAttribute("width")),
      }));
      expect(toggledOn.ann).toBe("on");
      expect(toggledOn.w).toBe(expectedTotalW);
      await ctx.close();
    } finally {
      await browser.close();
    }
  }, 15000);

  test("prove-failure-first: pre-annotation UI lint fails when pure UI frame has a layout error", async () => {
    const dir = join(tmpDir, "callout-lint-fail");
    const badHtmlPath = join(dir, "bad-ui.html");
    const manifestPath = join(dir, "proto.toml");

    // Intentional horizontal overflow (2200px wide block inside 1440px viewport)
    await Bun.write(
      badHtmlPath,
      `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Overflow</title></head>
      <body style="margin:0"><div id="target" style="width:2200px;height:120px;background:#fff;color:#111;">Wide overflow</div></body></html>`,
    );

    await Bun.write(
      manifestPath,
      `title = "Pre-Annotation Lint Fail Test"
out_dir = "out"
board = false

[[frames]]
id = "overflow-frame"
name = "Broken UI"
url = "bad-ui.html"
width = 1440
height = 900

[[frames.callouts]]
selector = "#target"
side = "left"
kind = "changed"
title = "Should fail pre-lint"
body = "Pure UI overflows horizontally."
`,
    );

    const res = await runCli(["proto", manifestPath, "--json", "--strict-public"], dir);
    expect(res.code).toBe(1);
    const payload = JSON.parse(res.stdout) as ProtoResult;
    expect(payload.lint_ran).toBe(true);
    const errors = payload.frames[0]?.findings.filter((f) => f.severity === "error") ?? [];
    expect(errors.length).toBeGreaterThan(0);
  });

  test("design report build compare block switches Before/After/Side-by-Side and opens 1:1 lightbox inside a Folio CSP sandbox iframe with 0 lint findings", async () => {
    const dir = join(tmpDir, "compare-folio");
    const specPath = join(dir, "spec.json");
    const outHtml = join(dir, "report.html");
    const imgA = join(dir, "before.png");
    const imgB = join(dir, "after.png");

    // Minimal valid 1x1 PNGs
    const pngBuf = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    await Bun.write(imgA, pngBuf);
    await Bun.write(imgB, pngBuf);

    await Bun.write(
      specPath,
      JSON.stringify({
        title: "Before/After Compare Switcher Test",
        profile: "visual-review",
        verdict: "Verify Folio-safe switcher and lightbox",
        sections: [
          {
            kind: "compare",
            heading: "Control Center",
            note: "Queue filtered to long-running and low-confidence exceptions only.",
            before: { src: "before.png", alt: "Before capture", label: "Before" },
            after: { src: "after.png", alt: "After capture", label: "After (Annotated)" },
          },
        ],
      }),
    );

    const res = await runCli(
      ["report", "build", specPath, "--out", outHtml, "--json", "--strict-public"],
      dir,
    );
    expect(res.code).toBe(0);
    const buildOut = JSON.parse(res.stdout) as {
      lint_ran: boolean;
      findings: { severity: string }[];
    };
    expect(buildOut.lint_ran).toBe(true);
    expect(buildOut.findings).toHaveLength(0);

    const reportHtml = readFileSync(outHtml, "utf8");
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/report.html") {
          return new Response(reportHtml, {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": "sandbox allow-scripts allow-downloads allow-popups",
            },
          });
        }
        return new Response(
          `<!doctype html><html><body style="margin:0"><iframe id="folio-frame" src="/report.html" sandbox="allow-scripts allow-downloads allow-popups" style="width:1440px;height:900px;border:0"></iframe></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    const browser = await launchChromium();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();

      // Host inside an iframe with Folio's exact CSP sandbox (no allow-same-origin!)
      await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: "networkidle" });

      const frame = page.frameLocator("#folio-frame");
      const grid = frame.locator(".compare-grid");
      expect(await grid.getAttribute("data-mode")).toBe("side-by-side");

      // Switch to After
      await frame.locator('.compare-tab[data-compare-mode="after"]').click();
      expect(await grid.getAttribute("data-mode")).toBe("after");
      expect(await frame.locator('.compare-pane[data-role="before"]').isHidden()).toBe(true);
      expect(await frame.locator('.compare-pane[data-role="after"]').isVisible()).toBe(true);

      // Switch to Before
      await frame.locator('.compare-tab[data-compare-mode="before"]').click();
      expect(await grid.getAttribute("data-mode")).toBe("before");
      expect(await frame.locator('.compare-pane[data-role="before"]').isVisible()).toBe(true);
      expect(await frame.locator('.compare-pane[data-role="after"]').isHidden()).toBe(true);

      // Click image to open Lightbox and toggle 1:1 Native zoom
      await frame.locator('.compare-pane[data-role="before"] img').click();
      const lightbox = frame.locator("#report-lightbox");
      expect(await lightbox.isVisible()).toBe(true);
      expect(await lightbox.getAttribute("data-zoom")).toBe("fit");

      await frame.locator("#report-lightbox-zoom").click();
      expect(await lightbox.getAttribute("data-zoom")).toBe("native");

      await frame.locator("#report-lightbox-close").click();
      expect(await lightbox.isHidden()).toBe(true);

      await ctx.close();
    } finally {
      await browser.close();
      server.stop(true);
    }
  });
});
