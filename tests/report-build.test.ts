import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { FindingSchema } from "../src/schemas.ts";

const BIN = resolve(import.meta.dir, "..", "bin", "design");

// Valid 1x1 PNG (IHDR width=1, height=1)
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const ReportBuildJsonOutputSchema = z.object({
  spec: z.string(),
  out: z.string(),
  folio_id: z.string().regex(/^[0-9a-f]{12}$/),
  folio_url: z.string().startsWith("http://127.0.0.1:7795/reports?r="),
  stylesheet_source: z.enum(["plugin:html-report-kit", "builtin-fallback"]),
  embedded_images: z.number().int().nonnegative(),
  image_mode: z.enum(["auto", "inline"]).optional(),
  sidecar_images: z.array(z.string()).optional(),
  video_mode: z.enum(["sidecar", "inline"]).optional(),
  sidecar_videos: z.array(z.string()).optional(),
  lint_ran: z.boolean(),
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
let samplePngPath = "";
let corruptPngPath = "";
let sampleVideoPath = "";

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "design-report-build-test-"));
  samplePngPath = join(tmpDir, "sample.png");
  corruptPngPath = join(tmpDir, "corrupt.png");
  sampleVideoPath = join(tmpDir, "sample.webm");

  writeFileSync(samplePngPath, Buffer.from(SAMPLE_PNG_BASE64, "base64"));
  writeFileSync(corruptPngPath, "not actually a png header", "utf8");

  // Generate a minimal valid 0.1s WebM clip so Chromium decodes it with zero errors
  const ff = Bun.spawn(
    [
      "ffmpeg",
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=white:s=320x180:d=0.1",
      "-c:v",
      "libvpx",
      sampleVideoPath,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const exitCode = await ff.exited;
  expect(exitCode).toBe(0);
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("design report build", () => {
  test("prove-failure-first: invalid JSON spec fails cleanly with exit code 2", async () => {
    const badSpec = join(tmpDir, "invalid-spec.json");
    const outHtml = join(tmpDir, "invalid-out.html");
    writeFileSync(
      badSpec,
      JSON.stringify({
        verdict: "Missing required title",
        sections: [{ kind: "unknown-block", text: "nope" }],
      }),
      "utf8",
    );

    const res = await runCli(
      ["report", "build", badSpec, "--out", outHtml, "--strict-public"],
      tmpDir,
    );
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("Invalid report spec");
    expect(existsSync(outHtml)).toBe(false);
  });

  test("prove-failure-first: corrupt local PNG fails decode header verification cleanly", async () => {
    const specPath = join(tmpDir, "corrupt-img-spec.json");
    const outHtml = join(tmpDir, "corrupt-img.html");
    writeFileSync(
      specPath,
      JSON.stringify({
        title: "Corrupt Image Test",
        sections: [
          {
            kind: "image",
            src: "corrupt.png",
            alt: "Corrupt PNG fixture",
          },
        ],
      }),
      "utf8",
    );

    const res = await runCli(
      ["report", "build", specPath, "--out", outHtml, "--no-lint", "--strict-public"],
      tmpDir,
    );
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("failed PNG decode header check");
    expect(existsSync(outHtml)).toBe(false);
  });

  test("prove-failure-first: report failing lint exits 1 by default and exits 0 with --no-lint", async () => {
    const specPath = join(tmpDir, "no-visual-spec.json");
    const outLinted = join(tmpDir, "no-visual-linted.html");
    const outSkipped = join(tmpDir, "no-visual-skipped.html");
    writeFileSync(
      specPath,
      JSON.stringify({
        title: "Text Only Report",
        timestamp: "2026-12-08 02:15 UTC",
        verdict: "Missing structural visual triggers lint",
        sections: [
          {
            kind: "text",
            heading: "Summary",
            paragraphs: ["Short summary with no diagram or chart."],
          },
        ],
      }),
      "utf8",
    );

    const lintedRes = await runCli(
      ["report", "build", specPath, "--out", outLinted, "--json", "--strict-public"],
      tmpDir,
    );
    expect(lintedRes.code).toBe(1);
    const lintedJson = ReportBuildJsonOutputSchema.parse(JSON.parse(lintedRes.stdout));
    expect(lintedJson.lint_ran).toBe(true);
    expect(lintedJson.findings.some((f) => f.rule === "report/requires-visual")).toBe(true);

    const skippedRes = await runCli(
      ["report", "build", specPath, "--out", outSkipped, "--no-lint", "--json", "--strict-public"],
      tmpDir,
    );
    expect(skippedRes.code).toBe(0);
    const skippedJson = ReportBuildJsonOutputSchema.parse(JSON.parse(skippedRes.stdout));
    expect(skippedJson.lint_ran).toBe(false);
    expect(skippedJson.findings).toEqual([]);
  }, 20000);

  test("full spec builds Folio-safe HTML, embeds local PNG + video controls, matches SHA-256 Folio ID, and passes lint report with 0 findings", async () => {
    const specPath = join(tmpDir, "full-spec.json");
    const outHtml = join(tmpDir, "nested", "full-report.html");
    const svgDiagram = `<svg viewBox="0 0 640 160" width="640" height="160" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Build pipeline flow"><rect class="node" x="16" y="40" width="160" height="64" rx="6" /><text x="36" y="76">Parse JSON spec</text><line class="edge" x1="176" y1="72" x2="236" y2="72" stroke-width="2" /><rect class="node" x="236" y="40" width="170" height="64" rx="6" /><text x="256" y="76">Embed assets + CSS</text><line class="edge" x1="406" y1="72" x2="466" y2="72" stroke-width="2" /><rect class="node" x="466" y="40" width="154" height="64" rx="6" /><text x="486" y="76">Run lint report</text></svg>`;

    writeFileSync(
      specPath,
      JSON.stringify({
        title: "CLI Startup & Report Kit Audit",
        timestamp: "2026-12-08 02:20 UTC",
        verdict: "Ship lazy imports and report builder",
        callout: {
          title: "Decision",
          text: "Adopt design report build to replace inline Python report scripts.",
          tone: "accent",
        },
        strip: [
          { label: "Startup p50", value: "17.3ms" },
          { label: "Speedup", value: "14.0x" },
          { label: "Lint findings", value: 0 },
        ],
        sections: [
          {
            kind: "cards",
            heading: "Architecture & latency",
            cards: [
              {
                title: "Report build pipeline",
                summary: "Single deterministic pass from JSON to Folio HTML.",
                svg: svgDiagram,
              },
              {
                title: "CLI startup median (5 runs)",
                bars: [
                  {
                    label: "Before (missing deps)",
                    value: 242.2,
                    display: "242.2ms",
                    before: true,
                  },
                  { label: "After (lazy imports)", value: 17.3, display: "17.3ms" },
                ],
              },
            ],
          },
          {
            kind: "table",
            heading: "Measurements",
            columns: [
              "Command",
              { label: "Before (ms)", numeric: true },
              { label: "After (ms)", numeric: true },
            ],
            rows: [
              ["design --help", 242.2, 17.3],
              ["design lint readme", 260.0, 32.0],
            ],
          },
          {
            kind: "list",
            heading: "Verification checks",
            items: [
              "Inline report-kit styles without external links.",
              "Verify PNG magic bytes before base64 embedding.",
              "Attach 0.5x, 1x, 1.5x, and 2x video speed controls.",
            ],
          },
          {
            kind: "image",
            heading: "Embedded screenshot",
            src: "sample.png",
            alt: "Sample PNG pixel",
            caption: "Captured local PNG encoded as base64 data URI.",
            width: 32,
            height: 32,
          },
          {
            kind: "video",
            heading: "Playback sample",
            src: "sample.webm",
            caption: "Recorded clip with native controls and speed selector.",
            width: 320,
            height: 180,
          },
          {
            kind: "details",
            summary: "Raw command log",
            blocks: [
              {
                kind: "code",
                code: "design report build spec.json --out report.html --strict-public",
              },
            ],
          },
        ],
      }),
      "utf8",
    );

    const res = await runCli(
      ["report", "build", specPath, "--out", outHtml, "--json", "--strict-public"],
      tmpDir,
    );
    expect(res.code).toBe(0);
    const parsed = ReportBuildJsonOutputSchema.parse(JSON.parse(res.stdout));

    const expectedId = createHash("sha256").update(resolve(outHtml)).digest("hex").slice(0, 12);
    expect(parsed.folio_id).toBe(expectedId);
    expect(parsed.folio_url).toBe(`http://127.0.0.1:7795/reports?r=${expectedId}`);
    expect(parsed.stylesheet_source).toBe("builtin-fallback");
    expect(parsed.embedded_images).toBe(1);
    expect(parsed.video_mode).toBe("sidecar");
    const expectedVideoSha12 = createHash("sha256")
      .update(readFileSync(sampleVideoPath))
      .digest("hex")
      .slice(0, 12);
    const expectedSidecarRel = `media/sample-${expectedVideoSha12}.webm`;
    expect(parsed.sidecar_videos).toEqual([expectedSidecarRel]);
    const sidecarAbs = join(dirname(outHtml), expectedSidecarRel);
    expect(existsSync(sidecarAbs)).toBe(true);
    expect(readFileSync(sidecarAbs).equals(readFileSync(sampleVideoPath))).toBe(true);
    expect(parsed.lint_ran).toBe(true);
    expect(parsed.findings).toEqual([]);

    const html = readFileSync(outHtml, "utf8");
    expect(html).toContain(`data:image/png;base64,${SAMPLE_PNG_BASE64}`);
    expect(html).toContain(`src="${expectedSidecarRel}"`);
    expect(html).toContain("playsinline");
    expect(html).not.toContain("data:video/");
    expect(html).toContain('type: "folio:height"');
    expect(html).toContain("ResizeObserver");
    expect(html).toContain("<details><summary>Raw command log</summary>");
    expect(html).toContain('value="0.5"');
    expect(html).toContain('value="1.5"');
    expect(html).toContain('value="2"');
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("sessionStorage");
    expect(html).not.toContain("contentDocument");
    expect(html).not.toMatch(/<base\b/i);

    // Re-verify standalone `design lint report` passes with 0 findings
    const lintCheck = await runCli(
      ["lint", "report", outHtml, "--json", "--strict-public"],
      tmpDir,
    );
    expect(lintCheck.code).toBe(0);
    const lintParsed = z
      .object({ findings: z.array(FindingSchema) })
      .parse(JSON.parse(lintCheck.stdout));
    expect(lintParsed.findings).toEqual([]);

    // Opt-in --inline-video still embeds base64 + playsinline, and lint flags data:video/
    const inlineOut = join(tmpDir, "nested", "inline-video-report.html");
    const inlineRes = await runCli(
      [
        "report",
        "build",
        specPath,
        "--out",
        inlineOut,
        "--inline-video",
        "--no-lint",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(inlineRes.code).toBe(0);
    const inlineParsed = ReportBuildJsonOutputSchema.parse(JSON.parse(inlineRes.stdout));
    expect(inlineParsed.video_mode).toBe("inline");
    expect(inlineParsed.sidecar_videos).toEqual([]);
    const inlineHtml = readFileSync(inlineOut, "utf8");
    expect(inlineHtml).toContain("data:video/webm;base64,");
    expect(inlineHtml).toContain("playsinline");

    const inlineLint = await runCli(
      ["lint", "report", inlineOut, "--json", "--strict-public"],
      tmpDir,
    );
    expect(inlineLint.code).toBe(1);
    const inlineLintParsed = z
      .object({ findings: z.array(FindingSchema) })
      .parse(JSON.parse(inlineLint.stdout));
    expect(inlineLintParsed.findings.some((f) => f.rule === "report/video-no-data-uri")).toBe(true);
    expect(inlineLintParsed.findings.some((f) => f.rule === "report/video-playsinline")).toBe(
      false,
    );
  }, 35000);

  test("rejects unsafe inline SVG with script or event handler", async () => {
    const specPath = join(tmpDir, "unsafe-svg-spec.json");
    const outHtml = join(tmpDir, "unsafe-svg.html");
    writeFileSync(
      specPath,
      JSON.stringify({
        title: "Unsafe SVG Test",
        sections: [
          {
            kind: "cards",
            cards: [
              {
                title: "Bad diagram",
                svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
              },
            ],
          },
        ],
      }),
      "utf8",
    );

    const res = await runCli(
      ["report", "build", specPath, "--out", outHtml, "--no-lint", "--strict-public"],
      tmpDir,
    );
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("Disallowed pattern in inline SVG");
  });

  test("inlines html-report-kit plugin stylesheet when active and falls back under --strict-public", async () => {
    const fakeCfg = join(tmpDir, "cfg");
    const pluginDir = join(fakeCfg, "plugins", "html-report-kit");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "plugin.toml"),
      `id = "html-report-kit"
version = "1.0.0"
api_version = 1
scope = "global"
hosts = ["design"]
capabilities = ["rules"]

[rules]
stylesheet = "report-kit.css"
`,
      "utf8",
    );
    writeFileSync(
      join(pluginDir, "report-kit.css"),
      `/* custom-plugin-marker */\nbody { margin: 0; background: #ffffff; color: #16181d; }\n`,
      "utf8",
    );

    const specPath = join(tmpDir, "plugin-css-spec.json");
    const outPlugin = join(tmpDir, "plugin-css.html");
    const outStrict = join(tmpDir, "strict-css.html");
    writeFileSync(
      specPath,
      JSON.stringify({
        title: "Plugin Stylesheet Check",
        sections: [{ kind: "text", paragraphs: ["Verify stylesheet source."] }],
      }),
      "utf8",
    );

    const runWithCfg = async (args: readonly string[]) => {
      const proc = Bun.spawn([BIN, ...args], {
        cwd: tmpDir,
        env: { ...process.env, DESIGN_CONFIG_DIR: fakeCfg },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, stdout, stderr };
    };

    const pluginRes = await runWithCfg([
      "report",
      "build",
      specPath,
      "--out",
      outPlugin,
      "--no-lint",
      "--json",
    ]);
    expect(pluginRes.code).toBe(0);
    const pluginJson = ReportBuildJsonOutputSchema.parse(JSON.parse(pluginRes.stdout));
    expect(pluginJson.stylesheet_source).toBe("plugin:html-report-kit");
    expect(readFileSync(outPlugin, "utf8")).toContain("custom-plugin-marker");

    const strictRes = await runWithCfg([
      "report",
      "build",
      specPath,
      "--out",
      outStrict,
      "--no-lint",
      "--strict-public",
      "--json",
    ]);
    expect(strictRes.code).toBe(0);
    const strictJson = ReportBuildJsonOutputSchema.parse(JSON.parse(strictRes.stdout));
    expect(strictJson.stylesheet_source).toBe("builtin-fallback");
    expect(readFileSync(outStrict, "utf8")).not.toContain("custom-plugin-marker");
  });

  test("auto-emits images > 256 KiB as relative media/... sidecars and supports --inline-images", async () => {
    // Build a valid PNG > 256 KiB (valid 1x1 PNG header + trailing padding chunk/bytes)
    const smallPng = Buffer.from(SAMPLE_PNG_BASE64, "base64");
    const largePngPath = join(tmpDir, "large-capture.png");
    const paddedPng = Buffer.concat([smallPng, Buffer.alloc(270 * 1024, 0x41)]);
    writeFileSync(largePngPath, paddedPng);

    const specPath = join(tmpDir, "sidecar-img-spec.json");
    const outAuto = join(tmpDir, "sidecar-img-auto", "report.html");
    const outInline = join(tmpDir, "sidecar-img-inline", "report.html");
    const svgDiagram = `<svg viewBox="0 0 640 160" width="640" height="160" xmlns="http://www.w3.org/2000/svg"><rect x="10" y="10" width="620" height="140" fill="#f7f7f8" stroke="#e3e5e9" /><text x="30" y="80">Visual</text></svg>`;

    writeFileSync(
      specPath,
      JSON.stringify({
        title: "Sidecar Image Threshold Test",
        timestamp: "2026-12-14 07:50 UTC",
        verdict: "Large images emit sidecars by default",
        sections: [
          {
            kind: "cards",
            cards: [{ title: "Diagram", svg: svgDiagram }],
          },
          {
            kind: "image",
            heading: "Small image",
            src: "sample.png",
            alt: "Small 1x1 PNG",
          },
          {
            kind: "image",
            heading: "Large image",
            src: "large-capture.png",
            alt: "Large PNG over 256 KiB",
          },
        ],
      }),
      "utf8",
    );

    const autoRes = await runCli(
      ["report", "build", specPath, "--out", outAuto, "--json", "--strict-public"],
      tmpDir,
    );
    expect(autoRes.code).toBe(0);
    const autoJson = ReportBuildJsonOutputSchema.parse(JSON.parse(autoRes.stdout));
    expect(autoJson.image_mode).toBe("auto");
    expect(autoJson.embedded_images).toBe(1);
    const expectedSha12 = createHash("sha256").update(paddedPng).digest("hex").slice(0, 12);
    const expectedRel = `media/large-capture-${expectedSha12}.png`;
    expect(autoJson.sidecar_images).toEqual([expectedRel]);
    expect(existsSync(join(dirname(outAuto), expectedRel))).toBe(true);
    expect(autoJson.findings).toEqual([]);

    const autoHtml = readFileSync(outAuto, "utf8");
    expect(autoHtml).toContain(`data:image/png;base64,${SAMPLE_PNG_BASE64}`);
    expect(autoHtml).toContain(`src="${expectedRel}"`);

    const inlineRes = await runCli(
      [
        "report",
        "build",
        specPath,
        "--out",
        outInline,
        "--inline-images",
        "--no-lint",
        "--json",
        "--strict-public",
      ],
      tmpDir,
    );
    expect(inlineRes.code).toBe(0);
    const inlineJson = ReportBuildJsonOutputSchema.parse(JSON.parse(inlineRes.stdout));
    expect(inlineJson.image_mode).toBe("inline");
    expect(inlineJson.embedded_images).toBe(2);
    expect(inlineJson.sidecar_images).toEqual([]);
  }, 25000);
});
