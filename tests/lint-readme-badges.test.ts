import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BIN = resolve(import.meta.dir, "..", "bin", "design");
let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "design-badges-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function lint(body: string): Promise<{ code: number; rules: string[] }> {
  const file = join(dir, `README-${Math.random().toString(36).slice(2)}.md`);
  writeFileSync(file, body);
  const proc = Bun.spawn([BIN, "lint", "readme", file, "--json", "--strict-public"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const parsed = JSON.parse(out) as { findings: { rule: string }[] };
  return { code, rules: parsed.findings.map((f) => f.rule) };
}

const badge = (label: string) =>
  `  <img src="https://img.shields.io/badge/${label}-x-555?style=flat-square" alt="${label}">`;

test("badge stack in the header fails readme/no-badge-stack", async () => {
  const r = await lint(
    `# tool\n\nShort intro.\n\n<p align="center">\n${badge("license")}\n${badge("rust")}\n${badge("platform")}\n</p>\n\n## Why\n\n- One.\n`,
  );
  expect(r.rules).toContain("readme/no-badge-stack");
  expect(r.code).not.toBe(0);
});

test("one CI badge in the header passes", async () => {
  const r = await lint(`# tool\n\nShort intro.\n\n${badge("ci")}\n\n## Why\n\n- One.\n`);
  expect(r.rules).not.toContain("readme/no-badge-stack");
});

test("badges below the first H2 are not the header", async () => {
  const r = await lint(
    `# tool\n\nShort intro.\n\n## Status\n\n${badge("a")}\n${badge("b")}\n${badge("c")}\n`,
  );
  expect(r.rules).not.toContain("readme/no-badge-stack");
});
