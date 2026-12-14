import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { isAllowedReportImageSrc } from "../src/lint-report.ts";
import { FindingSchema } from "../src/schemas.ts";

const BIN = resolve(import.meta.dir, "..", "bin", "design");

const ReportJsonOutputSchema = z.object({
  file: z.string(),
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
let badReport = "";
let cleanReport = "";

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "design-report-test-"));
  badReport = join(tmpDir, "bad-report.html");
  cleanReport = join(tmpDir, "clean-report.html");

  writeFileSync(
    badReport,
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<base href="/" />
<style>
  body { margin: 0; font-family: sans-serif; background: #ffffff; color: #161614; }
  .wrap { width: 720px; margin: 0 auto; }
  .eyebrow { text-transform: uppercase; letter-spacing: 1.5px; }
  .kpi-row { display: flex; gap: 10px; }
  .kpi-card { width: 160px; height: 70px; border: 1px solid #cbd5e1; border-radius: 8px; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <span class="eyebrow">BENCHMARK REPORT</span>
      <h1>Audit Summary</h1>
    </header>
    <div class="kpi-row">
      <div class="kpi-card">Pass 12</div>
      <div class="kpi-card">Fail 3</div>
      <div class="kpi-card">Skip 1</div>
    </div>
    <img src="relative-chart.png" alt="chart" width="120" height="60" />
    <video src="data:video/mp4;base64,AAAA"></video>
  </div>
  <script>
    const k = localStorage.getItem("state");
    const doc = window.frameElement && window.frameElement.contentDocument;
    void k; void doc;
  </script>
</body>
</html>`,
    "utf8",
  );

  writeFileSync(
    cleanReport,
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, sans-serif; background: #f8f7f3; color: #161614; font-size: 14px; }
  .wrap { max-width: 1200px; margin: 0 auto; padding: 20px 24px; }
  header { display: flex; justify-content: space-between; align-items: center; height: 64px; border-bottom: 1px solid #d4d0c5; }
  header h1 { margin: 0; font-size: 22px; }
  .diagram { margin-top: 16px; background: #ffffff; border: 1px solid #d4d0c5; padding: 12px; border-radius: 8px; }
  .video-box { margin-top: 16px; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>Architecture Decision Report</h1>
      <span>2026-12-06</span>
    </header>
    <main>
      <div class="diagram">
        <svg viewBox="0 0 600 140" width="600" height="140" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Pipeline diagram">
          <rect x="10" y="20" width="180" height="80" rx="8" fill="#eff6ff" stroke="#1d4ed8" />
          <text x="30" y="65" font-size="14" fill="#161614">Stage 1: Parse</text>
          <rect x="240" y="20" width="180" height="80" rx="8" fill="#f0fdf4" stroke="#15803d" />
          <text x="260" y="65" font-size="14" fill="#161614">Stage 2: Verify</text>
        </svg>
      </div>
      <div class="diagram">
        <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" alt="Embedded sample" width="16" height="16" />
      </div>
      <div class="video-box">
        <video id="demo-video" controls playsinline width="320" height="180"></video>
        <label for="speed-select">Speed</label>
        <select id="speed-select">
          <option value="0.5">0.5x</option>
          <option value="1" selected>1x</option>
          <option value="1.5">1.5x</option>
          <option value="2">2x</option>
        </select>
      </div>
    </main>
  </div>
  <script>
    const v = document.getElementById("demo-video");
    const s = document.getElementById("speed-select");
    if (v && s) s.addEventListener("change", () => { v.playbackRate = Number(s.value); });
  </script>
</body>
</html>`,
    "utf8",
  );
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("design lint report (real Chromium + Folio CSP)", () => {
  test("prove-failure-first: bad report fails with technical-report + Folio CSP + video rules", async () => {
    const res = await runCli(["lint", "report", badReport, "--json", "--strict-public"], tmpDir);
    expect(res.code).toBe(1);
    const parsed = ReportJsonOutputSchema.parse(JSON.parse(res.stdout));
    const rules = new Set(parsed.findings.map((f) => f.rule));

    expect(rules.has("report/min-width")).toBe(true);
    expect(rules.has("report/requires-visual")).toBe(true);
    expect(rules.has("report/img-data-uri")).toBe(true);
    expect(rules.has("report/folio-csp")).toBe(true);
    expect(rules.has("report/video-controls")).toBe(true);
    expect(rules.has("report/video-speed-control")).toBe(true);
    expect(rules.has("report/video-no-data-uri")).toBe(true);
    expect(rules.has("report/video-playsinline")).toBe(true);
    expect(rules.has("eyebrow")).toBe(true);
    expect(rules.has("utility/no-kpi-card-row")).toBe(true);
  }, 20000);

  test("clean Folio-safe report passes with zero findings", async () => {
    const res = await runCli(["lint", "report", cleanReport, "--json", "--strict-public"], tmpDir);
    expect(res.code).toBe(0);
    const parsed = ReportJsonOutputSchema.parse(JSON.parse(res.stdout));
    expect(parsed.findings).toEqual([]);
  }, 20000);

  test("isAllowedReportImageSrc allows data:image/* and relative media/... while rejecting external/absolute paths", () => {
    expect(isAllowedReportImageSrc("data:image/png;base64,AAAA")).toBe(true);
    expect(isAllowedReportImageSrc("media/hero-0123456789ab.png")).toBe(true);
    expect(isAllowedReportImageSrc("./media/hero-0123456789ab.webp")).toBe(true);
    expect(isAllowedReportImageSrc("media/")).toBe(false);
    expect(isAllowedReportImageSrc("media/../secret.png")).toBe(false);
    expect(isAllowedReportImageSrc("relative-chart.png")).toBe(false);
    expect(isAllowedReportImageSrc("/media/hero.png")).toBe(false);
    expect(isAllowedReportImageSrc("file:///tmp/hero.png")).toBe(false);
    expect(isAllowedReportImageSrc("https://example.com/hero.png")).toBe(false);
    expect(isAllowedReportImageSrc("http://example.com/hero.png")).toBe(false);
  });
});
