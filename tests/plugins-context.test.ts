import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { resolveBudget } from "../src/profiles.ts";
import { FindingSchema, TasteProfileSchema } from "../src/schemas.ts";

const BIN = resolve(import.meta.dir, "..", "bin", "design");

const ContextJsonSchema = z.object({
  strict_public: z.boolean(),
  active_profile: z.object({
    id: z.string(),
    scope: z.string(),
    brand_assets: z.record(z.string(), z.string()),
  }),
  available_profiles: z.array(z.string()),
  active_plugins: z.array(
    z.object({
      id: z.string(),
      scope: z.string(),
    }),
  ),
  plugin_assets: z.record(z.string(), z.string()),
});

const UiPluginLintSchema = z.object({
  findings: z.array(FindingSchema),
});

async function runCli(
  args: readonly string[],
  cwd: string,
  extraEnv: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([BIN, ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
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
let configDir = "";
let orgDir = "";
let projectDir = "";
let sampleHtml = "";

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "design-plugin-test-"));
  configDir = join(tmpDir, "config-home");
  orgDir = join(tmpDir, "org-plugins");
  projectDir = join(tmpDir, "project");
  mkdirSync(join(configDir, "plugins", "global-checker", "profiles"), { recursive: true });
  mkdirSync(join(orgDir, "acme-brand", "profiles"), { recursive: true });
  mkdirSync(join(projectDir, ".design", "plugins", "local-checker"), { recursive: true });

  // Layer 2: User-global plugin (real subprocess checking DomSnapshot)
  const globalScript = join(configDir, "plugins", "global-checker", "check.sh");
  writeFileSync(
    globalScript,
    `#!/usr/bin/env bash
set -euo pipefail
INPUT="$(cat)"
if echo "$INPUT" | grep -q '"dom_snapshot":null'; then
  echo '{"plugin_id":"global-checker","findings":[]}'
  exit 0
fi
cat <<'EOF'
{"plugin_id":"global-checker","findings":[{"severity":"error","rule":"private-global/marker","file":"page.html","line":0,"message":"global plugin received real DomSnapshot"}]}
EOF
exit 1
`,
    "utf8",
  );
  chmodSync(globalScript, 0o755);

  writeFileSync(
    join(configDir, "plugins", "global-checker", "plugin.toml"),
    `id = "global-checker"
version = "1.0.0"
api_version = 1
scope = "global"
hosts = ["design"]
capabilities = ["lint", "profiles"]

[lint]
cmd = ["./check.sh"]
hooks = ["ui"]
`,
    "utf8",
  );

  writeFileSync(
    join(configDir, "plugins", "global-checker", "profiles", "private-custom.toml"),
    `id = "private-custom"
mode = "utility"

[intent]
audience = "Internal operator"
job = "Review status"
cadence = "Daily"

[hierarchy]
focal_point = "Primary row"
header_style = "Compact bar"
grouping = ["Inline strip"]

[anti_patterns]
ban = ["KPI row"]

[budgets]
max_header_height_px = 72
max_font_size_px = 24
`,
    "utf8",
  );

  // Layer 3: Org plugin with brand assets & domain-media profile
  writeFileSync(
    join(orgDir, "acme-brand", "plugin.toml"),
    `id = "acme-brand"
version = "1.0.0"
api_version = 1
scope = "org"
hosts = ["design"]
capabilities = ["profiles", "assets"]

[assets]
logo = "logo.svg"
`,
    "utf8",
  );

  writeFileSync(
    join(orgDir, "acme-brand", "profiles", "acme-ops.toml"),
    `id = "acme-ops"
mode = "domain-media"

[intent]
audience = "Operations lead"
job = "Inspect incident timeline"
cadence = "Operational"

[brand]
official_logo_svg = "/opt/acme/logo.svg"
logo_rule = "Embed official SVG"
tokens_css = "/opt/acme/tokens.css"
colors = { canvas = "#f0f4f8", navy = "#0c213c" }

[hierarchy]
focal_point = "Video player with attached camera switcher"
header_style = "Compact top nav"
grouping = ["Attach camera switcher to player"]

[anti_patterns]
ban = ["Detached switcher"]

[budgets]
theme = "light"
max_header_height_px = 116
max_font_size_px = 26
max_hue_buckets = 3
tabular_nums = true
require_official_logo = true
allow_treg_domain_media = true
`,
    "utf8",
  );

  // Layer 4: Project-local plugin
  const localScript = join(projectDir, ".design", "plugins", "local-checker", "check.sh");
  writeFileSync(
    localScript,
    `#!/usr/bin/env bash
set -euo pipefail
cat >/dev/null
cat <<'EOF'
{"plugin_id":"local-checker","findings":[{"severity":"warning","rule":"project-local/notice","file":"page.html","line":0,"message":"project local plugin ran"}]}
EOF
exit 0
`,
    "utf8",
  );
  chmodSync(localScript, 0o755);

  writeFileSync(
    join(projectDir, ".design", "plugins", "local-checker", "plugin.toml"),
    `id = "local-checker"
version = "1.0.0"
api_version = 1
scope = "project"
hosts = ["design"]
capabilities = ["lint"]

[lint]
cmd = ["./check.sh"]
hooks = ["ui"]
`,
    "utf8",
  );

  sampleHtml = join(projectDir, "page.html");
  writeFileSync(
    sampleHtml,
    `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>body{margin:0;background:#fff;color:#111;font-family:sans-serif;font-size:14px}header{height:52px}h1{margin:0;font-size:20px}</style></head>
<body><header><h1>Clean Page</h1></header><main><p>Ready.</p></main></body>
</html>`,
    "utf8",
  );
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("Plugin API v1, 4-layer precedence, and --strict-public isolation", () => {
  test("context loads global + org + project layers when strict-public is off", async () => {
    const res = await runCli(["context", "--profile", "acme-ops", "--json"], projectDir, {
      DESIGN_CONFIG_DIR: configDir,
      DESIGN_ORG_PLUGINS: orgDir,
    });
    expect(res.code).toBe(0);
    const ctx = ContextJsonSchema.parse(JSON.parse(res.stdout));
    expect(ctx.strict_public).toBe(false);
    expect(ctx.active_profile.id).toBe("acme-ops");
    expect(ctx.active_profile.scope).toBe("org");
    expect(ctx.active_profile.brand_assets.official_logo_svg).toBe("/opt/acme/logo.svg");
    expect(ctx.available_profiles).toContain("private-custom");
    expect(ctx.available_profiles).toContain("acme-ops");
    expect(ctx.active_plugins.map((p) => p.id)).toEqual([
      "global-checker",
      "acme-brand",
      "local-checker",
    ]);
  });

  test("context isolates global and org plugins when --strict-public is set", async () => {
    const res = await runCli(["context", "--strict-public", "--json"], projectDir, {
      DESIGN_CONFIG_DIR: configDir,
      DESIGN_ORG_PLUGINS: orgDir,
    });
    expect(res.code).toBe(0);
    const ctx = ContextJsonSchema.parse(JSON.parse(res.stdout));
    expect(ctx.strict_public).toBe(true);
    expect(ctx.available_profiles).not.toContain("private-custom");
    expect(ctx.available_profiles).not.toContain("acme-ops");
    expect(ctx.active_plugins.map((p) => p.id)).toEqual(["local-checker"]);
  });

  test("real subprocess plugin receives DomSnapshot and is isolated by --strict-public", async () => {
    // Without --strict-public: global-checker fires and returns exit code 1 with private-global/marker
    const unisolated = await runCli(["lint", "ui", sampleHtml, "--json"], projectDir, {
      DESIGN_CONFIG_DIR: configDir,
      DESIGN_ORG_PLUGINS: orgDir,
    });
    expect(unisolated.code).toBe(1);
    const uParsed = UiPluginLintSchema.parse(JSON.parse(unisolated.stdout));
    expect(uParsed.findings.some((f) => f.rule === "private-global/marker")).toBe(true);
    expect(uParsed.findings.some((f) => f.rule === "project-local/notice")).toBe(true);

    // With --strict-public: global-checker is skipped; local-checker warning only -> exit 0
    const isolated = await runCli(
      ["lint", "ui", sampleHtml, "--json", "--strict-public"],
      projectDir,
      {
        DESIGN_CONFIG_DIR: configDir,
        DESIGN_ORG_PLUGINS: orgDir,
      },
    );
    expect(isolated.code).toBe(0);
    const iParsed = UiPluginLintSchema.parse(JSON.parse(isolated.stdout));
    expect(iParsed.findings.some((f) => f.rule === "private-global/marker")).toBe(false);
    expect(iParsed.findings.some((f) => f.rule === "project-local/notice")).toBe(true);
  }, 20000);

  test("Zod TasteProfileSchema validates domain-media profile with brand and custom budgets", () => {
    const raw = Bun.TOML.parse(
      `id = "ops-sample"
mode = "domain-media"

[intent]
audience = "Ops"
job = "Review"
cadence = "Live"

[brand]
official_logo_svg = "/assets/logo.svg"
colors = { canvas = "#ffffff", accent = "#1d4ed8" }

[hierarchy]
focal_point = "Player"
header_style = "Compact"
grouping = ["Group A"]

[anti_patterns]
ban = ["Clutter"]

[budgets]
theme = "light"
max_header_height_px = 116
max_font_size_px = 26
max_hue_buckets = 3
tabular_nums = true
allow_treg_domain_media = true
`,
    );
    const parsed = TasteProfileSchema.parse(raw);
    expect(parsed.id).toBe("ops-sample");
    expect(parsed.mode).toBe("domain-media");
    expect(parsed.brand?.official_logo_svg).toBe("/assets/logo.svg");
  });

  test("legacy profile TOML setting no_caption_slop parses cleanly and is ignored", () => {
    const raw = Bun.TOML.parse(
      `id = "legacy-profile"
mode = "utility"

[intent]
audience = "Dev"
job = "Check"
cadence = "Daily"

[hierarchy]
focal_point = "Main list"
header_style = "Compact"

[anti_patterns]
ban = []

[budgets]
no_caption_slop = true
no_eyebrows = true
`,
    );
    const parsed = TasteProfileSchema.parse(raw);
    const budget = resolveBudget(parsed);
    expect(budget.flags.has("no-eyebrows")).toBe(true);
  });
});
