import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { FindingSchema } from "../src/schemas.ts";

const BIN = resolve(import.meta.dir, "..", "bin", "design");

const ReadmeJsonOutputSchema = z.object({
  file: z.string(),
  strict_public: z.boolean(),
  intro_words: z.number(),
  findings: z.array(FindingSchema),
});

async function runCli(args: readonly string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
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

This tool will revolutionize your workflow with a game-changing and seamless experience that has far too many words in the opening header introduction paragraph so it clearly exceeds the twenty five word limit.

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

Read the [usage guide](docs/usage.md).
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
    expect(rules.has("readme/broken-link")).toBe(true);
    expect(rules.has("readme/missing-alt")).toBe(true);
    expect(rules.has("readme/image-kb-budget")).toBe(true);
    expect(rules.has("readme/theme-picture-pairing")).toBe(true);
  });

  test("clean README passes with zero findings", async () => {
    const res = await runCli(["lint", "readme", cleanDir, "--json", "--strict-public"], tmpDir);
    expect(res.code).toBe(0);
    const parsed = ReadmeJsonOutputSchema.parse(JSON.parse(res.stdout));
    expect(parsed.findings).toEqual([]);
  });
});
