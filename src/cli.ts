import type { ContextTarget } from "./context.ts";
import {
  type Finding,
  STANDARD_VIEWPORT_PRESETS,
  VIEWPORT_PRESETS,
  type ViewportPreset,
} from "./schemas.ts";
import type { ThemeMode } from "./ui-rules.ts";

type CliCommand =
  | {
      readonly kind: "lint-ui";
      readonly target: string;
      readonly profile?: string;
      readonly storageState?: string;
      readonly viewports?: readonly ViewportPreset[];
      readonly themes?: readonly ThemeMode[];
      readonly vw?: number;
      readonly vh?: number;
      readonly json: boolean;
      readonly strictPublic: boolean;
    }
  | {
      readonly kind: "lint-readme";
      readonly targets: readonly string[];
      readonly json: boolean;
      readonly strictPublic: boolean;
    }
  | {
      readonly kind: "lint-report";
      readonly file: string;
      readonly json: boolean;
      readonly strictPublic: boolean;
    }
  | {
      readonly kind: "report-build";
      readonly spec: string;
      readonly out: string;
      readonly audience?: string;
      readonly imageMode: "auto" | "inline";
      readonly videoMode: "sidecar" | "inline";
      readonly lintMode: "lint" | "skip";
      readonly json: boolean;
      readonly strictPublic: boolean;
    }
  | {
      readonly kind: "audit";
      readonly manifest: string;
      readonly outDir?: string;
      readonly viewports?: readonly ViewportPreset[];
      readonly storageState?: string;
      readonly profile?: string;
      readonly concurrency?: number;
      readonly failOnError: boolean;
      readonly json: boolean;
      readonly strictPublic: boolean;
    }
  | {
      readonly kind: "proto";
      readonly manifest: string;
      readonly outDir?: string;
      readonly storageState?: string;
      readonly lint: boolean;
      readonly boardOverride?: boolean;
      readonly json: boolean;
      readonly strictPublic: boolean;
    }
  | {
      readonly kind: "context";
      readonly profile?: string;
      readonly target: ContextTarget;
      readonly strictPublic: boolean;
      readonly json: boolean;
    }
  | {
      readonly kind: "media";
      readonly manifest: string;
      readonly json: boolean;
    }
  | {
      readonly kind: "verify-video";
      readonly urls: readonly string[];
      readonly timeoutMs?: number;
      readonly cookies: readonly { readonly name: string; readonly value: string }[];
      readonly skipPlayback: boolean;
      readonly json: boolean;
    }
  | { readonly kind: "help" };

const HELP_TEXT = `design - check UI, READMEs and HTML reports against your taste in a real browser

Usage:
  design lint ui <url-or-file> [--profile NAME] [--viewports desktop,laptop,tablet-landscape,tablet,mobile,mobile-landscape|all|all-extended] [--theme light|dark|both] [--storage-state FILE] [--vw W] [--vh H] [--json] [--strict-public]
  design lint readme <path-or-repo> [more-paths...] [--json] [--strict-public]
  design lint report <file> [--json] [--strict-public]
  design report build <spec.json> --out <dest.html> [--audience NAME] [--inline-images] [--inline-video] [--no-lint] [--json] [--strict-public]
  design verify-video <url...> [--json] [--timeout-ms <ms>] [--cookie <name=val>] [--skip-playback]
  design audit <manifest.toml> [--viewports ...] [--out <dir>] [--storage-state FILE] [--profile NAME] [--concurrency N] [--fail-on-error] [--json] [--strict-public]
  design proto <manifest.toml> [--out <dir>] [--storage-state FILE] [--lint] [--board|--no-board] [--json] [--strict-public]
  design context [--profile NAME] [--target ui|readme|report] [--strict-public] [--json]
  design media <manifest.toml> [--json]
`;

function parseFlagValue(args: readonly string[], idx: number, flag: string): string {
  const val = args[idx + 1];
  if (!val || val.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function parseIntFlag(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid integer for ${flag}: ${raw}`);
  }
  return n;
}

function parseTargetFlag(raw: string): ContextTarget {
  if (raw === "ui" || raw === "readme" || raw === "report") {
    return raw;
  }
  throw new Error(`Invalid --target '${raw}'. Expected ui, readme, or report.`);
}

function isViewportPreset(value: string): value is ViewportPreset {
  return (VIEWPORT_PRESETS as readonly string[]).includes(value);
}

export function parseViewportsFlag(raw: string): ViewportPreset[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(
      "Empty --viewports list. Expected desktop, laptop, tablet-landscape, tablet, mobile, mobile-landscape, all, or all-extended.",
    );
  }
  const out: ViewportPreset[] = [];
  for (const p of parts) {
    if (p === "all") {
      for (const preset of STANDARD_VIEWPORT_PRESETS) {
        if (!out.includes(preset)) out.push(preset);
      }
    } else if (p === "all-extended") {
      for (const preset of VIEWPORT_PRESETS) {
        if (!out.includes(preset)) out.push(preset);
      }
    } else if (isViewportPreset(p)) {
      if (!out.includes(p)) out.push(p);
    } else {
      throw new Error(
        `Invalid viewport '${p}'. Expected desktop, laptop, tablet-landscape, tablet, mobile, mobile-landscape, all, or all-extended.`,
      );
    }
  }
  return out;
}

function parseThemesFlag(raw: string): ThemeMode[] {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "light") return ["light"];
  if (trimmed === "dark") return ["dark"];
  if (trimmed === "both" || trimmed === "light,dark" || trimmed === "dark,light") {
    return trimmed === "dark,light" ? ["dark", "light"] : ["light", "dark"];
  }
  throw new Error(`Invalid theme '${raw}'. Expected light, dark, or both.`);
}

export function parseArgs(argv: readonly string[]): CliCommand {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { kind: "help" };
  }

  const [cmd, sub, ...rest] = argv;
  if (cmd === "lint") {
    if (sub === "ui") {
      let target = "";
      let profile: string | undefined;
      let storageState: string | undefined;
      let viewports: ViewportPreset[] | undefined;
      let themes: ThemeMode[] | undefined;
      let vw: number | undefined;
      let vh: number | undefined;
      let json = false;
      let strictPublic = false;

      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i] ?? "";
        if (a === "--profile") {
          profile = parseFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--storage-state") {
          storageState = parseFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--viewports") {
          viewports = parseViewportsFlag(parseFlagValue(rest, i, a));
          i += 1;
        } else if (a === "--theme") {
          themes = parseThemesFlag(parseFlagValue(rest, i, a));
          i += 1;
        } else if (a === "--vw") {
          vw = parseIntFlag(parseFlagValue(rest, i, a), a);
          i += 1;
        } else if (a === "--vh") {
          vh = parseIntFlag(parseFlagValue(rest, i, a), a);
          i += 1;
        } else if (a === "--json") {
          json = true;
        } else if (a === "--strict-public") {
          strictPublic = true;
        } else if (a.startsWith("--")) {
          throw new Error(`Unknown option: ${a}`);
        } else if (!target) {
          target = a;
        } else {
          throw new Error(`Unexpected positional argument: ${a}`);
        }
      }
      if (!target) {
        throw new Error(
          "Usage: design lint ui <url-or-file> [--profile NAME] [--theme light|dark|both] [--vw W] [--vh H] [--json] [--strict-public]",
        );
      }
      return {
        kind: "lint-ui",
        target,
        profile,
        storageState,
        viewports,
        themes,
        vw,
        vh,
        json,
        strictPublic,
      };
    }

    if (sub === "readme") {
      const targets: string[] = [];
      let json = false;
      let strictPublic = false;

      for (const a of rest) {
        if (a === "--json") json = true;
        else if (a === "--strict-public") strictPublic = true;
        else if (a.startsWith("--")) throw new Error(`Unknown option: ${a}`);
        else targets.push(a);
      }
      if (targets.length === 0) {
        throw new Error(
          "Usage: design lint readme <path-or-repo> [more-paths...] [--json] [--strict-public]",
        );
      }
      return { kind: "lint-readme", targets, json, strictPublic };
    }

    if (sub === "report") {
      let file = "";
      let json = false;
      let strictPublic = false;

      for (const a of rest) {
        if (a === "--json") json = true;
        else if (a === "--strict-public") strictPublic = true;
        else if (a.startsWith("--")) throw new Error(`Unknown option: ${a}`);
        else if (!file) file = a;
        else throw new Error(`Unexpected positional argument: ${a}`);
      }
      if (!file) {
        throw new Error("Usage: design lint report <file> [--json] [--strict-public]");
      }
      return { kind: "lint-report", file, json, strictPublic };
    }

    throw new Error(`Unknown lint subcommand '${sub ?? ""}'. Expected ui, readme, or report.`);
  }

  if (cmd === "report") {
    if (sub === "build") {
      let spec = "";
      let out = "";
      let audience: string | undefined;
      let imageMode: "auto" | "inline" = "auto";
      let videoMode: "sidecar" | "inline" = "sidecar";
      let lintMode: "lint" | "skip" = "lint";
      let json = false;
      let strictPublic = false;

      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i] ?? "";
        if (a === "--out") {
          out = parseFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--audience") {
          audience = parseFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--inline-images") {
          imageMode = "inline";
        } else if (a === "--inline-video") {
          videoMode = "inline";
        } else if (a === "--no-lint") {
          lintMode = "skip";
        } else if (a === "--json") {
          json = true;
        } else if (a === "--strict-public") {
          strictPublic = true;
        } else if (a.startsWith("--")) {
          throw new Error(`Unknown option: ${a}`);
        } else if (!spec) {
          spec = a;
        } else {
          throw new Error(`Unexpected positional argument: ${a}`);
        }
      }
      if (!spec || !out) {
        throw new Error(
          "Usage: design report build <spec.json> --out <dest.html> [--audience NAME] [--inline-images] [--inline-video] [--no-lint] [--json] [--strict-public]",
        );
      }
      return {
        kind: "report-build",
        spec,
        out,
        audience,
        imageMode,
        videoMode,
        lintMode,
        json,
        strictPublic,
      };
    }

    throw new Error(`Unknown report subcommand '${sub ?? ""}'. Expected build.`);
  }

  if (cmd === "audit") {
    const allRest = sub ? [sub, ...rest] : [];
    let manifest = "";
    let outDir: string | undefined;
    let viewports: ViewportPreset[] | undefined;
    let storageState: string | undefined;
    let profile: string | undefined;
    let concurrency: number | undefined;
    let failOnError = false;
    let json = false;
    let strictPublic = false;

    for (let i = 0; i < allRest.length; i += 1) {
      const a = allRest[i] ?? "";
      if (a === "--out") {
        outDir = parseFlagValue(allRest, i, a);
        i += 1;
      } else if (a === "--viewports") {
        viewports = parseViewportsFlag(parseFlagValue(allRest, i, a));
        i += 1;
      } else if (a === "--storage-state") {
        storageState = parseFlagValue(allRest, i, a);
        i += 1;
      } else if (a === "--profile") {
        profile = parseFlagValue(allRest, i, a);
        i += 1;
      } else if (a === "--concurrency") {
        const parsed = parseIntFlag(parseFlagValue(allRest, i, a), a);
        if (parsed < 1 || parsed > 12) {
          throw new Error(
            `Invalid --concurrency '${parsed}'. Expected an integer between 1 and 12.`,
          );
        }
        concurrency = parsed;
        i += 1;
      } else if (a === "--fail-on-error") {
        failOnError = true;
      } else if (a === "--json") {
        json = true;
      } else if (a === "--strict-public") {
        strictPublic = true;
      } else if (a.startsWith("--")) {
        throw new Error(`Unknown option: ${a}`);
      } else if (!manifest) {
        manifest = a;
      } else {
        throw new Error(`Unexpected positional argument: ${a}`);
      }
    }
    if (!manifest) {
      throw new Error(
        "Usage: design audit <manifest.toml> [--viewports ...] [--out <dir>] [--storage-state FILE] [--profile NAME] [--concurrency N] [--fail-on-error] [--json] [--strict-public]",
      );
    }
    return {
      kind: "audit",
      manifest,
      outDir,
      viewports,
      storageState,
      profile,
      concurrency,
      failOnError,
      json,
      strictPublic,
    };
  }

  if (cmd === "proto") {
    const allRest = sub ? [sub, ...rest] : [];
    let manifest = "";
    let outDir: string | undefined;
    let storageState: string | undefined;
    let lint = false;
    let boardOverride: boolean | undefined;
    let json = false;
    let strictPublic = false;

    for (let i = 0; i < allRest.length; i += 1) {
      const a = allRest[i] ?? "";
      if (a === "--out") {
        outDir = parseFlagValue(allRest, i, a);
        i += 1;
      } else if (a === "--storage-state") {
        storageState = parseFlagValue(allRest, i, a);
        i += 1;
      } else if (a === "--lint") {
        lint = true;
      } else if (a === "--board") {
        boardOverride = true;
      } else if (a === "--no-board") {
        boardOverride = false;
      } else if (a === "--json") {
        json = true;
      } else if (a === "--strict-public") {
        strictPublic = true;
      } else if (a.startsWith("--")) {
        throw new Error(`Unknown option: ${a}`);
      } else if (!manifest) {
        manifest = a;
      } else {
        throw new Error(`Unexpected positional argument: ${a}`);
      }
    }
    if (!manifest) {
      throw new Error(
        "Usage: design proto <manifest.toml> [--out <dir>] [--storage-state FILE] [--lint] [--board|--no-board] [--json] [--strict-public]",
      );
    }
    return {
      kind: "proto",
      manifest,
      outDir,
      storageState,
      lint,
      boardOverride,
      json,
      strictPublic,
    };
  }

  if (cmd === "context") {
    const allRest = sub ? [sub, ...rest] : [];
    let profile: string | undefined;
    let target: ContextTarget = "ui";
    let strictPublic = false;
    let json = false;

    for (let i = 0; i < allRest.length; i += 1) {
      const a = allRest[i] ?? "";
      if (a === "--profile") {
        profile = parseFlagValue(allRest, i, a);
        i += 1;
      } else if (a === "--target") {
        target = parseTargetFlag(parseFlagValue(allRest, i, a));
        i += 1;
      } else if (a === "--strict-public") {
        strictPublic = true;
      } else if (a === "--json") {
        json = true;
      } else {
        throw new Error(`Unknown option: ${a}`);
      }
    }
    return { kind: "context", profile, target, strictPublic, json };
  }

  if (cmd === "media") {
    const allRest = sub ? [sub, ...rest] : [];
    let manifest = "";
    let json = false;
    for (const a of allRest) {
      if (a === "--json") json = true;
      else if (a.startsWith("--")) throw new Error(`Unknown option: ${a}`);
      else if (!manifest) manifest = a;
      else throw new Error(`Unexpected positional argument: ${a}`);
    }
    if (!manifest) {
      throw new Error("Usage: design media <manifest.toml> [--json]");
    }
    return { kind: "media", manifest, json };
  }

  if (cmd === "verify-video") {
    const allRest = sub ? [sub, ...rest] : [];
    const urls: string[] = [];
    const cookies: { readonly name: string; readonly value: string }[] = [];
    let timeoutMs: number | undefined;
    let skipPlayback = false;
    let json = false;

    for (let i = 0; i < allRest.length; i += 1) {
      const a = allRest[i] ?? "";
      if (a === "--timeout-ms") {
        timeoutMs = parseIntFlag(parseFlagValue(allRest, i, a), a);
        i += 1;
      } else if (a === "--cookie") {
        const rawCookie = parseFlagValue(allRest, i, a);
        const eqIdx = rawCookie.indexOf("=");
        if (eqIdx <= 0) {
          throw new Error(`Invalid --cookie '${rawCookie}'. Expected NAME=VALUE.`);
        }
        const name = rawCookie.slice(0, eqIdx).trim();
        const value = rawCookie.slice(eqIdx + 1);
        if (!name) {
          throw new Error(`Invalid --cookie '${rawCookie}'. Cookie name cannot be empty.`);
        }
        cookies.push({ name, value });
        i += 1;
      } else if (a === "--skip-playback") {
        skipPlayback = true;
      } else if (a === "--json") {
        json = true;
      } else if (a.startsWith("--")) {
        throw new Error(`Unknown option: ${a}`);
      } else {
        urls.push(a);
      }
    }
    if (urls.length === 0) {
      throw new Error(
        "Usage: design verify-video <url...> [--json] [--timeout-ms <ms>] [--cookie <name=val>] [--skip-playback]",
      );
    }
    return { kind: "verify-video", urls, timeoutMs, cookies, skipPlayback, json };
  }

  throw new Error(`Unknown command '${cmd}'. Run 'design --help' for usage.`);
}

function formatFindingsText(label: string, findings: readonly Finding[]): string {
  if (findings.length === 0) {
    return `PASS ${label} (0 findings)\n`;
  }
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const lines = [
    `${errors > 0 ? "FAIL" : "PASS"} ${label} (${errors} error(s), ${warnings} warning(s))`,
  ];
  for (const f of findings) {
    const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
    const plug = f.plugin_id ? ` [plugin:${f.plugin_id}]` : "";
    lines.push(`  [${f.severity}] ${f.rule}${plug} ${loc} — ${f.message}`);
  }
  return `${lines.join("\n")}\n`;
}

function hasErrors(findings: readonly Finding[]): boolean {
  return findings.some((f) => f.severity === "error");
}

// Wait until the kernel has the bytes: process.exit() right after a plain write to a
// pipe dropped everything past 128 KiB, so `design lint ui ... --json | ...` got cut-off JSON.
function writeStdout(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (err) => (err ? reject(err) : resolve()));
  });
}

async function main(): Promise<void> {
  let command: CliCommand;
  try {
    command = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }

  const cwd = process.cwd();

  try {
    switch (command.kind) {
      case "help": {
        await writeStdout(HELP_TEXT);
        process.exit(0);
        break;
      }
      case "lint-ui": {
        const { lintUi } = await import("./lint-ui.ts");
        const res = await lintUi({
          target: command.target,
          cwd,
          profile: command.profile,
          storageState: command.storageState,
          viewports: command.viewports,
          themes: command.themes,
          viewportWidth: command.vw,
          viewportHeight: command.vh,
          strictPublic: command.strictPublic,
        });
        if (command.json) {
          await writeStdout(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          await writeStdout(formatFindingsText(`${res.target} [${res.profile}]`, res.findings));
        }
        process.exit(hasErrors(res.findings) ? 1 : 0);
        break;
      }
      case "lint-readme": {
        const { lintReadme } = await import("./lint-readme.ts");
        const results = await Promise.all(
          command.targets.map((target) =>
            lintReadme({
              target,
              cwd,
              strictPublic: command.strictPublic,
            }),
          ),
        );
        if (command.json) {
          const payload = results.length === 1 ? results[0] : { results };
          await writeStdout(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          for (const res of results) {
            await writeStdout(formatFindingsText(res.file, res.findings));
          }
        }
        process.exit(results.some((r) => hasErrors(r.findings)) ? 1 : 0);
        break;
      }
      case "lint-report": {
        const { lintReport } = await import("./lint-report.ts");
        const res = await lintReport({
          file: command.file,
          cwd,
          strictPublic: command.strictPublic,
        });
        if (command.json) {
          await writeStdout(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          await writeStdout(formatFindingsText(`${res.file} [${res.profile}]`, res.findings));
        }
        process.exit(hasErrors(res.findings) ? 1 : 0);
        break;
      }
      case "report-build": {
        const { buildReport } = await import("./report-build.ts");
        const res = await buildReport({
          specPath: command.spec,
          outPath: command.out,
          cwd,
          audience: command.audience,
          imageMode: command.imageMode,
          videoMode: command.videoMode,
          lintMode: command.lintMode,
          strictPublic: command.strictPublic,
        });
        if (command.json) {
          await writeStdout(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          const sidecarSuffix =
            res.sidecar_images.length > 0 ? `, sidecar_images=${res.sidecar_images.length}` : "";
          await writeStdout(
            `Built ${res.out} (profile=${res.profile}, stylesheet=${res.stylesheet_source}, images=${res.embedded_images}${sidecarSuffix})\n`,
          );
          await writeStdout(`Folio: ${res.folio_url}\n`);
          if (res.lint_ran) {
            await writeStdout(formatFindingsText(`${res.out} [technical-report]`, res.findings));
          }
        }
        process.exit(res.lint_ran && hasErrors(res.findings) ? 1 : 0);
        break;
      }
      case "audit": {
        const { formatAuditText, runAudit } = await import("./audit.ts");
        const res = await runAudit({
          manifestPath: command.manifest,
          cwd,
          outDir: command.outDir,
          viewports: command.viewports,
          storageState: command.storageState,
          profile: command.profile,
          concurrency: command.concurrency,
          strictPublic: command.strictPublic,
        });
        if (command.json) {
          await writeStdout(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          await writeStdout(formatAuditText(res));
        }
        process.exit(command.failOnError && res.rollup.error_count > 0 ? 1 : 0);
        break;
      }
      case "proto": {
        const { runProto } = await import("./proto.ts");
        const res = await runProto({
          manifestPath: command.manifest,
          cwd,
          outDir: command.outDir,
          storageState: command.storageState,
          lint: command.lint,
          boardOverride: command.boardOverride,
          strictPublic: command.strictPublic,
        });
        if (command.json) {
          await writeStdout(`${JSON.stringify(res, null, 2)}\n`);
        } else {
          await writeStdout(
            `Captured ${res.frames.length} frame(s) in ${res.out_dir}${res.board_html ? ` (board=${res.board_html})` : ""}\n`,
          );
          for (const f of res.frames) {
            const annSuffix = f.annotated_png ? ` (annotated=${f.annotated_png})` : "";
            await writeStdout(`  - ${f.id} (${f.width}x${f.height}): ${f.png}${annSuffix}\n`);
            if (res.lint_ran && f.findings.length > 0) {
              await writeStdout(formatFindingsText(`frame:${f.id}`, f.findings));
            }
          }
        }
        const lintFailed = res.lint_ran && res.frames.some((f) => hasErrors(f.findings));
        process.exit(lintFailed ? 1 : 0);
        break;
      }
      case "context": {
        const { buildContextOutput, formatContextText } = await import("./context.ts");
        const out = buildContextOutput({
          repoRoot: cwd,
          profile: command.profile,
          target: command.target,
          strictPublic: command.strictPublic,
        });
        if (command.json) {
          await writeStdout(`${JSON.stringify(out, null, 2)}\n`);
        } else {
          await writeStdout(formatContextText(out));
        }
        process.exit(0);
        break;
      }
      case "media": {
        const { runMediaCapture } = await import("./media.ts");
        const out = await runMediaCapture({
          manifestPath: command.manifest,
          cwd,
        });
        if (command.json) {
          await writeStdout(`${JSON.stringify(out, null, 2)}\n`);
        } else {
          await writeStdout(`Captured ${out.files.length} file(s) in ${out.out_dir}:\n`);
          for (const f of out.files) {
            await writeStdout(`  - ${f}\n`);
          }
        }
        process.exit(0);
        break;
      }
      case "verify-video": {
        const { formatVerifyVideoText, verifyVideoUrls } = await import("./verify-video.ts");
        const out = await verifyVideoUrls({
          urls: command.urls,
          timeoutMs: command.timeoutMs,
          cookies: command.cookies,
          skipPlayback: command.skipPlayback,
        });
        if (command.json) {
          await writeStdout(`${JSON.stringify(out, null, 2)}\n`);
        } else {
          await writeStdout(formatVerifyVideoText(out));
        }
        process.exit(out.ok ? 0 : 1);
        break;
      }
      default: {
        const _exhaustive: never = command;
        return _exhaustive;
      }
    }
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
}

if (import.meta.main) {
  await main();
}
