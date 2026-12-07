import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

const BIN = resolve(import.meta.dir, "..", "bin", "design");

const MediaJsonSchema = z.object({
  out_dir: z.string(),
  files: z.array(z.string()),
});

const ExtractJsonSchema = z.object({
  tokens_file: z.string(),
  used_measure_script: z.boolean(),
});

async function runCli(
  args: readonly string[],
  cwd: string,
  extraEnv?: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([BIN, ...args], {
    cwd,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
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
let sampleHtml = "";
let manifestToml = "";

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "design-media-extract-test-"));
  sampleHtml = join(tmpDir, "demo.html");
  manifestToml = join(tmpDir, "media.toml");

  writeFileSync(
    sampleHtml,
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; background: #f8f7f3; color: #161614; }
  @media (prefers-color-scheme: dark) {
    body { background: #161614; color: #f8f7f3; }
  }
</style>
</head>
<body><h1>Media Capture Fixture</h1></body>
</html>`,
    "utf8",
  );

  writeFileSync(
    manifestToml,
    `out_dir = "shots"

[[shots]]
name = "hero"
url = "demo.html"
width = 640
height = 360
themes = ["light", "dark"]
formats = ["png", "webp"]
wait_ms = 50
`,
    "utf8",
  );
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("design media and design extract", () => {
  test("design media captures real light/dark PNG and WebP files via Playwright + ffmpeg", async () => {
    const res = await runCli(["media", manifestToml, "--json"], tmpDir);
    expect(res.code).toBe(0);
    const parsed = MediaJsonSchema.parse(JSON.parse(res.stdout));
    expect(parsed.files.length).toBe(4);

    for (const file of parsed.files) {
      expect(existsSync(file)).toBe(true);
      const buf = readFileSync(file);
      expect(buf.length).toBeGreaterThan(100);
      if (file.endsWith(".png")) {
        expect(buf[0]).toBe(0x89);
        expect(buf[1]).toBe(0x50);
      }
      if (file.endsWith(".webp")) {
        expect(buf.subarray(0, 4).toString("ascii")).toBe("RIFF");
        expect(buf.subarray(8, 12).toString("ascii")).toBe("WEBP");
      }
    }
  }, 20000);

  test("design extract invokes measure.mjs on a real PNG and emits valid starter tokens.toml", async () => {
    const outDir = join(tmpDir, "extracted");
    const capturedPng = join(tmpDir, "shots", "hero-light.png");
    expect(existsSync(capturedPng)).toBe(true);
    const res = await runCli(["extract", capturedPng, "--out", outDir, "--json"], tmpDir);
    expect(res.code).toBe(0);
    const parsed = ExtractJsonSchema.parse(JSON.parse(res.stdout));
    expect(existsSync(parsed.tokens_file)).toBe(true);

    const TokensSchema = z.object({
      colors: z.record(z.string(), z.string()),
      typography: z.record(z.string(), z.string()),
      spacing: z.record(z.string(), z.number()),
    });
    const parsedToml = TokensSchema.parse(Bun.TOML.parse(readFileSync(parsed.tokens_file, "utf8")));
    expect(parsedToml.colors.bg).toBeTruthy();
    expect(parsedToml.typography.sans).toBeTruthy();
    expect(parsedToml.spacing.unit_px).toBe(4);
  }, 20000);
});
