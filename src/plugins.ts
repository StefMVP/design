import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { CORE_PROFILES } from "./profiles.ts";
import {
  type DesignProjectConfig,
  DesignProjectConfigSchema,
  type DomSnapshot,
  type Finding,
  PLUGIN_API_VERSION,
  PluginManifestSchema,
  type PluginOutcome,
  PluginRequestSchema,
  PluginResponseSchema,
  type PluginScope,
  type RouteOverride,
  type TasteProfile,
  TasteProfileSchema,
} from "./schemas.ts";

export interface DiscoveredPlugin {
  readonly id: string;
  readonly version: string;
  readonly scope: PluginScope;
  readonly dir: string;
  readonly capabilities: readonly string[];
  readonly lint: { readonly cmd: readonly string[]; readonly hooks: readonly string[] } | null;
  readonly briefPath: string | null;
  readonly assets: Readonly<Record<string, string>>;
}

export interface ProfileSource {
  readonly profile: TasteProfile;
  readonly scope: PluginScope;
  readonly source: string;
}

export interface ResolvedDesignContext {
  readonly repoRoot: string;
  readonly strictPublic: boolean;
  readonly projectConfig: DesignProjectConfig;
  readonly plugins: readonly DiscoveredPlugin[];
  readonly profiles: ReadonlyMap<string, ProfileSource>;
  readonly assetPaths: Readonly<Record<string, string>>;
}

export function getUserConfigDir(): string {
  const override = process.env.DESIGN_CONFIG_DIR;
  if (override && override.trim().length > 0) {
    return resolve(override);
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && xdg.trim().length > 0) {
    return join(resolve(xdg), "design");
  }
  return join(homedir(), ".config", "design");
}

function parseTomlFile(filePath: string): unknown {
  const raw = readFileSync(filePath, "utf8");
  return Bun.TOML.parse(raw);
}

function listSubdirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .map((name) => join(dir, name))
      .filter((full) => {
        try {
          return statSync(full).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

function loadProfilesFromDir(
  dir: string,
  scope: PluginScope,
  sourceLabel: string,
  target: Map<string, ProfileSource>,
): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir)
    .filter((f) => f.endsWith(".toml"))
    .sort();
  for (const name of entries) {
    const full = join(dir, name);
    const parsed = TasteProfileSchema.safeParse(parseTomlFile(full));
    if (!parsed.success) {
      throw new Error(`Invalid taste profile ${full}: ${parsed.error.message}`);
    }
    target.set(parsed.data.id, {
      profile: parsed.data,
      scope,
      source: `${sourceLabel}:${full}`,
    });
  }
}

function loadPluginDir(
  dir: string,
  expectedScope: PluginScope,
  profiles: Map<string, ProfileSource>,
  assets: Record<string, string>,
): DiscoveredPlugin | null {
  const manifestPath = join(dir, "plugin.toml");
  if (!existsSync(manifestPath)) return null;

  const raw = parseTomlFile(manifestPath);
  const parsed = PluginManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid plugin manifest ${manifestPath}: ${parsed.error.message}`);
  }
  const m = parsed.data;
  if (!m.hosts.includes("design")) {
    return null;
  }

  const profilesDir = m.profiles_dir
    ? isAbsolute(m.profiles_dir)
      ? m.profiles_dir
      : resolve(dir, m.profiles_dir)
    : join(dir, "profiles");
  if (existsSync(profilesDir)) {
    loadProfilesFromDir(profilesDir, expectedScope, `plugin:${m.id}`, profiles);
  }

  const resolvedAssets: Record<string, string> = {};
  if (m.assets) {
    for (const [k, v] of Object.entries(m.assets)) {
      const resolved = isAbsolute(v) ? v : resolve(dir, v);
      resolvedAssets[k] = resolved;
      assets[`${m.id}.${k}`] = resolved;
    }
  }
  if (m.rules?.stylesheet) {
    const resolved = isAbsolute(m.rules.stylesheet)
      ? m.rules.stylesheet
      : resolve(dir, m.rules.stylesheet);
    resolvedAssets.stylesheet = resolved;
    assets[`${m.id}.stylesheet`] = resolved;
  }
  const briefPath = m.prompt?.brief
    ? isAbsolute(m.prompt.brief)
      ? m.prompt.brief
      : resolve(dir, m.prompt.brief)
    : null;

  return {
    id: m.id,
    version: m.version,
    scope: expectedScope,
    dir,
    capabilities: m.capabilities,
    lint: m.lint ?? null,
    briefPath,
    assets: resolvedAssets,
  };
}

export function loadProjectConfig(repoRoot: string): DesignProjectConfig {
  const cfgPath = join(repoRoot, ".design", "config.toml");
  if (!existsSync(cfgPath)) {
    return DesignProjectConfigSchema.parse({});
  }
  const parsed = DesignProjectConfigSchema.safeParse(parseTomlFile(cfgPath));
  if (!parsed.success) {
    throw new Error(`Invalid project config ${cfgPath}: ${parsed.error.message}`);
  }
  return parsed.data;
}

export interface ResolvedRouteOverrides {
  readonly profile?: string;
  readonly ignoreRules: ReadonlySet<string>;
  readonly matchedOverrides: readonly RouteOverride[];
}

function extractUrlPathname(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    const cleaned = rawUrl.split(/[?#]/, 1)[0] ?? rawUrl;
    return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
  }
}

export function matchRoutePattern(pathname: string, pattern: string): boolean {
  if (pattern.length > 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
    const body = pattern.slice(1, -1);
    const re = new RegExp(body);
    return re.test(pathname);
  }
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const globbed = escaped
    .replaceAll("**", "\u0000")
    .replaceAll("*", "[^/]*")
    .replaceAll("\u0000", ".*");
  return new RegExp(`^${globbed}$`).test(pathname);
}

export function resolveRouteOverrides(
  url: string,
  projectConfig: DesignProjectConfig,
  routeProfile?: string,
  routeIgnoreRules?: readonly string[],
): ResolvedRouteOverrides {
  const pathname = extractUrlPathname(url);
  const matchedOverrides: RouteOverride[] = [];
  const ignoreRules = new Set<string>();
  let overrideProfile: string | undefined;

  for (const override of projectConfig.route_overrides ?? []) {
    if (matchRoutePattern(pathname, override.pattern)) {
      matchedOverrides.push(override);
      if (override.profile) {
        overrideProfile = override.profile;
      }
      for (const rule of override.ignore_rules) {
        ignoreRules.add(rule);
      }
    }
  }

  for (const rule of routeIgnoreRules ?? []) {
    ignoreRules.add(rule);
  }

  return {
    profile: routeProfile ?? overrideProfile,
    ignoreRules,
    matchedOverrides,
  };
}

export function resolveDesignContext(options: {
  readonly repoRoot: string;
  readonly strictPublic: boolean;
}): ResolvedDesignContext {
  const repoRoot = resolve(options.repoRoot);
  const projectConfig = loadProjectConfig(repoRoot);
  const strictPublic = options.strictPublic || projectConfig.strict_public === true;

  const plugins: DiscoveredPlugin[] = [];
  const profiles = new Map<string, ProfileSource>();
  const assetPaths: Record<string, string> = {};

  // Layer 1: Core built-in profiles
  for (const [id, profile] of CORE_PROFILES) {
    profiles.set(id, { profile, scope: "core", source: "core" });
  }

  // Layer 2: User-global plugins (~/.config/design/plugins/*/plugin.toml)
  // Isolated when --strict-public is set.
  if (!strictPublic) {
    const globalPluginsDir = join(getUserConfigDir(), "plugins");
    for (const dir of listSubdirs(globalPluginsDir)) {
      const plugin = loadPluginDir(dir, "global", profiles, assetPaths);
      if (plugin) plugins.push(plugin);
    }
  }

  // Layer 3: Workspace / org plugins (DESIGN_ORG_PLUGINS, .design/org-plugins/*, config org_paths)
  // Isolated when --strict-public is set.
  if (!strictPublic) {
    const envOrg = process.env.DESIGN_ORG_PLUGINS;
    if (envOrg && envOrg.trim().length > 0) {
      for (const entry of envOrg.split(":").filter((s) => s.trim().length > 0)) {
        const resolved = resolve(entry);
        const direct = loadPluginDir(resolved, "org", profiles, assetPaths);
        if (direct) {
          plugins.push(direct);
        } else {
          for (const dir of listSubdirs(resolved)) {
            const plugin = loadPluginDir(dir, "org", profiles, assetPaths);
            if (plugin) plugins.push(plugin);
          }
        }
      }
    }
    const orgDir = join(repoRoot, ".design", "org-plugins");
    for (const dir of listSubdirs(orgDir)) {
      const plugin = loadPluginDir(dir, "org", profiles, assetPaths);
      if (plugin) plugins.push(plugin);
    }
    for (const rel of projectConfig.plugins?.org_paths ?? []) {
      const resolved = isAbsolute(rel) ? rel : resolve(repoRoot, rel);
      const plugin = loadPluginDir(resolved, "org", profiles, assetPaths);
      if (plugin) {
        plugins.push(plugin);
      } else {
        throw new Error(`Configured org plugin path '${resolved}' has no valid plugin.toml.`);
      }
    }
  }

  // Layer 4: Project-local plugins & profiles (.design/plugins/*, .design/profiles/*, .design/config.toml)
  const localPluginsDir = join(repoRoot, ".design", "plugins");
  for (const dir of listSubdirs(localPluginsDir)) {
    const plugin = loadPluginDir(dir, "project", profiles, assetPaths);
    if (plugin) plugins.push(plugin);
  }

  const localProfilesDir = join(repoRoot, ".design", "profiles");
  if (existsSync(localProfilesDir)) {
    loadProfilesFromDir(localProfilesDir, "project", "project", profiles);
  }

  for (const rel of projectConfig.plugins?.paths ?? []) {
    const resolved = isAbsolute(rel) ? rel : resolve(repoRoot, rel);
    const plugin = loadPluginDir(resolved, "project", profiles, assetPaths);
    if (plugin) {
      plugins.push(plugin);
    } else {
      throw new Error(`Configured plugin path '${resolved}' has no valid plugin.toml.`);
    }
  }

  for (const [name, spec] of Object.entries(projectConfig.plugins?.inline ?? {})) {
    plugins.push({
      id: name,
      version: "inline",
      scope: "project",
      dir: repoRoot,
      capabilities: ["lint"],
      lint: { cmd: spec.cmd, hooks: spec.hooks },
      briefPath: null,
      assets: {},
    });
  }

  return {
    repoRoot,
    strictPublic,
    projectConfig,
    plugins,
    profiles,
    assetPaths,
  };
}

function resolveExecutable(cmd0: string, pluginDir: string): string {
  if (cmd0.startsWith(".") || cmd0.includes("/")) {
    return isAbsolute(cmd0) ? cmd0 : resolve(pluginDir, cmd0);
  }
  return cmd0;
}

async function invokeLintPlugin(options: {
  readonly plugin: DiscoveredPlugin;
  readonly repoRoot: string;
  readonly hook: string;
  readonly files: readonly string[];
  readonly projectConfig: DesignProjectConfig;
  readonly domSnapshot: DomSnapshot | null;
}): Promise<PluginOutcome> {
  const { plugin, repoRoot, hook, files, projectConfig, domSnapshot } = options;
  if (!plugin.lint) {
    return { status: "skipped", plugin_id: plugin.id, reason: "no [lint] command configured" };
  }

  const request = PluginRequestSchema.parse({
    api_version: PLUGIN_API_VERSION,
    hook,
    repo_root: repoRoot,
    project_config: projectConfig,
    dom_snapshot: domSnapshot,
    files: [...files],
  });

  const [cmd0, ...rest] = plugin.lint.cmd;
  if (!cmd0) {
    return { status: "failed", plugin_id: plugin.id, message: "empty [lint].cmd" };
  }
  const exe = resolveExecutable(cmd0, plugin.dir);

  try {
    const proc = Bun.spawn([exe, ...rest], {
      cwd: repoRoot,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    proc.stdin.write(JSON.stringify(request));
    proc.stdin.end();

    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (exitCode !== 0 && exitCode !== 1) {
      return {
        status: "failed",
        plugin_id: plugin.id,
        message: `exited with code ${exitCode}: ${stderrText.trim()}`,
      };
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(stdoutText);
    } catch (err) {
      return {
        status: "failed",
        plugin_id: plugin.id,
        message: `invalid JSON response: ${String(err)}`,
      };
    }

    const parsed = PluginResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      return {
        status: "failed",
        plugin_id: plugin.id,
        message: `schema mismatch in plugin response: ${parsed.error.message}`,
      };
    }

    const pluginId = parsed.data.plugin_id.length > 0 ? parsed.data.plugin_id : plugin.id;
    const seenKeys = new Set<string>();
    const findings: Finding[] = [];
    for (const f of parsed.data.findings) {
      const normalized = { ...f, plugin_id: f.plugin_id ?? pluginId };
      const key = `${normalized.plugin_id}|${normalized.rule}|${normalized.message}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      findings.push(normalized);
    }

    if (findings.length === 0 && exitCode === 0) {
      return { status: "passed", plugin_id: pluginId };
    }
    if (findings.length === 0 && exitCode === 1) {
      return {
        status: "failed",
        plugin_id: pluginId,
        message: "exited with code 1 but returned zero findings",
      };
    }
    return { status: "findings", plugin_id: pluginId, findings };
  } catch (err) {
    return {
      status: "failed",
      plugin_id: plugin.id,
      message: `failed to spawn '${exe}': ${String(err)}`,
    };
  }
}

export async function runLintPlugins(options: {
  readonly context: ResolvedDesignContext;
  readonly hook: "ui" | "readme" | "report";
  readonly files: readonly string[];
  readonly domSnapshot: DomSnapshot | null;
}): Promise<{
  readonly outcomes: readonly PluginOutcome[];
  readonly findings: readonly Finding[];
}> {
  const { context, hook, files, domSnapshot } = options;
  const outcomes: PluginOutcome[] = [];
  const findings: Finding[] = [];

  for (const plugin of context.plugins) {
    if (!plugin.lint) {
      outcomes.push({
        status: "skipped",
        plugin_id: plugin.id,
        reason: "no [lint] command",
      });
      continue;
    }
    if (plugin.lint.hooks.length > 0 && !plugin.lint.hooks.includes(hook)) {
      outcomes.push({
        status: "skipped",
        plugin_id: plugin.id,
        reason: `hook '${hook}' not subscribed`,
      });
      continue;
    }
    // Enforce --strict-public firewall at execution boundary as well.
    if (context.strictPublic && (plugin.scope === "global" || plugin.scope === "org")) {
      outcomes.push({
        status: "skipped",
        plugin_id: plugin.id,
        reason: "disabled by --strict-public",
      });
      continue;
    }

    const outcome = await invokeLintPlugin({
      plugin,
      repoRoot: context.repoRoot,
      hook,
      files,
      projectConfig: context.projectConfig,
      domSnapshot,
    });

    switch (outcome.status) {
      case "passed":
      case "skipped":
        outcomes.push(outcome);
        break;
      case "findings":
        findings.push(...outcome.findings);
        outcomes.push(outcome);
        break;
      case "failed":
        outcomes.push(outcome);
        findings.push({
          severity: "error",
          rule: "plugin/runtime-error",
          file: plugin.dir,
          line: 0,
          message: `Plugin '${outcome.plugin_id}' failed: ${outcome.message}`,
          plugin_id: outcome.plugin_id,
        });
        break;
      default: {
        const _exhaustive: never = outcome;
        return _exhaustive;
      }
    }
  }

  return { outcomes, findings };
}
