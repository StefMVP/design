import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { FindingSchema } from "../src/schemas.ts";

const BIN = resolve(import.meta.dir, "..", "bin", "design");

const ReadmeJsonOutputSchema = z.object({
  file: z.string(),
  profile: z.string(),
  strict_public: z.boolean(),
  intro_words: z.number(),
  max_intro_words: z.number(),
  findings: z.array(FindingSchema),
});

const MultiReadmeJsonOutputSchema = z.object({
  results: z.array(ReadmeJsonOutputSchema),
});

function makePngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24, 0);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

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
let badDir = "";
let cleanDir = "";

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "design-readme-test-"));
  badDir = join(tmpDir, "bad");
  cleanDir = join(tmpDir, "clean");
  mkdirSync(badDir, { recursive: true });
  mkdirSync(cleanDir, { recursive: true });

  // Oversized image (> 500 KB) for bad README
  writeFileSync(join(badDir, "huge.png"), Buffer.alloc(520 * 1024, 0));
  writeFileSync(
    join(badDir, "README.md"),
    `INTRODUCING THE PLATFORM

# Bad Tool

This tool will revolutionize your workflow — with a game-changing and seamless experience that has far too many words in the opening header introduction paragraph so it clearly exceeds the twenty five word limit.

It's not just a linter, it's a paradigm shift. Whether you're a solo dev or a big team, it is built with speed in mind.

See [missing guide](docs/does-not-exist.md).

![](huge.png)
`,
    "utf8",
  );

  // Clean README with small light/dark images and valid local link
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  mkdirSync(join(cleanDir, "docs"), { recursive: true });
  writeFileSync(join(cleanDir, "docs", "usage.md"), "# Usage\n", "utf8");
  writeFileSync(join(cleanDir, "hero-light.png"), tinyPng);
  writeFileSync(join(cleanDir, "hero-dark.png"), tinyPng);
  writeFileSync(
    join(cleanDir, "README.md"),
    `# Clean Tool

Fast local linter for static sites and reports.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="hero-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="hero-light.png" />
  <img src="hero-light.png" alt="Clean Tool CLI output preview" />
</picture>

## Documentation

Read the [usage guide](docs/usage.md). Inline code like \`a — b\` and \`leverage()\` and numeric ranges like 2026–2027 are allowed.

> Quoted text like "it's not just a tool, it's a revolution — seamless" is exempt.
`,
    "utf8",
  );
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("design lint readme", () => {
  test("prove-failure-first: bad README triggers all expected rules", async () => {
    const res = await runCli(["lint", "readme", badDir, "--json", "--strict-public"], tmpDir);
    expect(res.code).toBe(1);
    const parsed = ReadmeJsonOutputSchema.parse(JSON.parse(res.stdout));
    const rules = new Set(parsed.findings.map((f) => f.rule));

    expect(rules.has("readme/no-eyebrow")).toBe(true);
    expect(rules.has("readme/intro-word-cap")).toBe(true);
    expect(rules.has("readme/unslop")).toBe(true);
    expect(rules.has("readme/no-em-dash")).toBe(true);
    expect(rules.has("readme/broken-link")).toBe(true);
    expect(rules.has("readme/missing-alt")).toBe(true);
    expect(rules.has("readme/image-kb-budget")).toBe(true);
    expect(rules.has("readme/theme-picture-pairing")).toBe(true);

    const unslopMsgs = parsed.findings
      .filter((f) => f.rule === "readme/unslop")
      .map((f) => f.message);
    expect(unslopMsgs.some((m) => m.includes("negative parallelism"))).toBe(true);
    expect(unslopMsgs.some((m) => m.includes("whether-you're-X-or-Y"))).toBe(true);
    expect(unslopMsgs.some((m) => m.includes("AI framing"))).toBe(true);
  });

  test("clean README passes with zero findings", async () => {
    const res = await runCli(["lint", "readme", cleanDir, "--json", "--strict-public"], tmpDir);
    expect(res.code).toBe(0);
    const parsed = ReadmeJsonOutputSchema.parse(JSON.parse(res.stdout));
    expect(parsed.profile).toBe("readme-editorial");
    expect(parsed.max_intro_words).toBe(25);
    expect(parsed.findings).toEqual([]);
  });

  test("banner-first HTML README counts tagline words and checks banner dimensions", async () => {
    const htmlBadDir = join(tmpDir, "html-bad");
    const htmlGoodDir = join(tmpDir, "html-good");
    mkdirSync(htmlBadDir, { recursive: true });
    mkdirSync(htmlGoodDir, { recursive: true });

    // Square 400x400 banner triggers readme/banner-dimensions warning; >25 word centered intro triggers intro-word-cap
    writeFileSync(join(htmlBadDir, "banner-light.png"), makePngHeader(400, 400));
    writeFileSync(join(htmlBadDir, "banner-dark.png"), makePngHeader(400, 400));
    writeFileSync(
      join(htmlBadDir, "README.md"),
      `<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="banner-dark.png">
    <img src="banner-light.png" alt="Demo banner">
  </picture>
</p>

<p align="center">
  <b>This opening centered tagline paragraph has far too many words so that it clearly exceeds the twenty five word editorial budget even when there is no markdown heading above it.</b>
</p>

## Install
`,
      "utf8",
    );

    const badRes = await runCli(
      ["lint", "readme", htmlBadDir, "--json", "--strict-public"],
      tmpDir,
    );
    expect(badRes.code).toBe(1);
    const badParsed = ReadmeJsonOutputSchema.parse(JSON.parse(badRes.stdout));
    expect(badParsed.intro_words).toBeGreaterThan(25);
    const badRules = new Set(badParsed.findings.map((f) => f.rule));
    expect(badRules.has("readme/intro-word-cap")).toBe(true);
    expect(badRules.has("readme/banner-dimensions")).toBe(true);

    // Wide 1280x560 banner and short tagline pass cleanly
    writeFileSync(join(htmlGoodDir, "banner-light.png"), makePngHeader(1280, 560));
    writeFileSync(join(htmlGoodDir, "banner-dark.png"), makePngHeader(1280, 560));
    writeFileSync(
      join(htmlGoodDir, "README.md"),
      `<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="banner-dark.png">
    <img src="banner-light.png" alt="Demo banner">
  </picture>
</p>

<p align="center">
  <b>Fast local linter for Markdown vaults.</b><br>
  One binary serves desktop, phone, and CLI.
</p>

## Install
`,
      "utf8",
    );

    const goodRes = await runCli(
      ["lint", "readme", htmlGoodDir, "--json", "--strict-public"],
      tmpDir,
    );
    expect(goodRes.code).toBe(0);
    const goodParsed = ReadmeJsonOutputSchema.parse(JSON.parse(goodRes.stdout));
    expect(goodParsed.intro_words).toBe(13);
    expect(goodParsed.findings).toEqual([]);
  });

  test("multi-target CLI lints multiple README paths in one call", async () => {
    const res = await runCli(
      ["lint", "readme", badDir, cleanDir, "--json", "--strict-public"],
      tmpDir,
    );
    expect(res.code).toBe(1);
    const parsed = MultiReadmeJsonOutputSchema.parse(JSON.parse(res.stdout));
    expect(parsed.results.length).toBe(2);
    expect(parsed.results[0]?.findings.length).toBeGreaterThan(0);
    expect(parsed.results[1]?.findings).toEqual([]);
  });
});
