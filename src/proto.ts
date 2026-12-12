import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { launchChromium } from "./browser.ts";
import { selectProfile } from "./context.ts";
import { resolveDesignContext } from "./plugins.ts";
import { resolveBudget } from "./profiles.ts";
import { type Finding, ProtoManifestSchema } from "./schemas.ts";
import { collectViewportFindings, RawBrowserEvalSchema } from "./ui-rules.ts";
import { buildBrowserEvalConfig, evaluateDomInPage } from "./ui-snapshot.ts";

export interface ProtoFrameResult {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly png: string;
  readonly note: string | null;
  readonly findings: readonly Finding[];
}

export interface ProtoResult {
  readonly manifest: string;
  readonly title: string;
  readonly out_dir: string;
  readonly board_html: string | null;
  readonly proto_json: string;
  readonly lint_ran: boolean;
  readonly frames: readonly ProtoFrameResult[];
}

interface BoardFramePayload {
  readonly id: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly note: string | null;
  readonly dataUri: string;
}

function resolveTargetUrl(rawUrl: string, manifestDir: string): string {
  if (/^(https?|file):\/\//i.test(rawUrl)) {
    return rawUrl;
  }
  const abs = isAbsolute(rawUrl) ? rawUrl : resolve(manifestDir, rawUrl);
  if (!existsSync(abs)) {
    throw new Error(`Proto frame target does not exist: ${abs}`);
  }
  return pathToFileURL(abs).href;
}

function resolveInlineOrFile(raw: string, baseDir: string): string {
  if (!raw.includes("\n")) {
    const candidate = isAbsolute(raw) ? raw : resolve(baseDir, raw);
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return readFileSync(candidate, "utf8");
    }
  }
  return raw;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

export function renderProtoBoardHtml(options: {
  readonly title: string;
  readonly frames: readonly BoardFramePayload[];
}): string {
  const { title, frames } = options;
  const serializedFrames = safeJsonForScript(frames);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
:root {
  color-scheme: light;
  --canvas: #efefed;
  --panel: rgba(255, 255, 255, 0.94);
  --ink: #16181d;
  --muted: #5b616e;
  --line: rgba(0, 0, 0, 0.1);
  --accent: #2557d6;
  --font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; overflow: hidden; overscroll-behavior: none; }
body { background: var(--canvas); color: var(--ink); font: 13px/1.4 var(--font); font-variant-numeric: tabular-nums; }
.pb-topbar {
  position: fixed; top: 0; left: 0; right: 0; height: 48px; z-index: 10;
  display: flex; align-items: center; gap: 12px; padding: 0 16px;
  background: var(--panel); border-bottom: 1px solid var(--line);
  backdrop-filter: blur(8px);
}
.pb-title {
  font-size: 14px; font-weight: 600; white-space: nowrap; margin: 0;
  max-width: 340px; overflow: hidden; text-overflow: ellipsis; flex: none;
}
.pb-jump {
  display: flex; align-items: center; gap: 6px; overflow-x: auto; min-width: 0; flex: 1;
  scrollbar-width: none;
}
.pb-jump::-webkit-scrollbar { display: none; }
.pb-jump button {
  border: 1px solid var(--line); background: #fff; color: var(--ink);
  font: inherit; font-size: 12px; padding: 4px 10px; border-radius: 6px;
  cursor: pointer; white-space: nowrap; max-width: 240px; overflow: hidden; text-overflow: ellipsis;
  flex: none;
}
.pb-jump button:hover { border-color: var(--accent); color: var(--accent); }
.pb-viewport {
  position: fixed; inset: 48px 0 0 0; overflow: hidden; cursor: grab;
  touch-action: none; outline: none;
}
.pb-viewport.panning { cursor: grabbing; }
.pb-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; --inv: 1; --z: 1; }
.pb-item { position: absolute; left: 0; top: 0; }
.pb-item-head {
  position: absolute; left: 0; bottom: 100%; transform-origin: 0 100%;
  transform: scale(var(--inv)); display: flex; align-items: baseline; gap: 8px;
  width: calc(var(--fw, 320) * var(--z, 1) * 1px); max-width: calc(var(--fw, 320) * var(--z, 1) * 1px);
  height: 26px; padding-bottom: 4px; overflow: hidden; white-space: nowrap;
  color: var(--muted); font-size: 12px;
}
.pb-item-name {
  color: var(--ink); font-weight: 600; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.pb-item-dim { flex: none; font-size: 11px; }
.pb-item-solo { color: var(--accent); text-decoration: none; flex: none; margin-left: auto; }
.pb-item-solo:hover { text-decoration: underline; }
.pb-item[data-narrow="true"] .pb-item-dim { display: none; }
.pb-frame {
  background: #fff; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08), 0 0 0 1px var(--line);
  border-radius: 4px; overflow: hidden;
}
.pb-frame img { display: block; pointer-events: none; user-select: none; }
.pb-note {
  position: absolute; left: 0; top: 100%; margin-top: 6px;
  width: calc(var(--fw, 320) * var(--z, 1) * 1px); max-width: calc(var(--fw, 320) * var(--z, 1) * 1px);
  color: var(--muted); font-size: 12px; line-height: 1.35;
  transform-origin: 0 0; transform: scale(var(--inv));
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.pb-world[data-compact="true"] .pb-note { display: none; }
.pb-status {
  position: fixed; left: 14px; bottom: 14px; z-index: 10;
  max-width: min(560px, calc(100vw - 260px)); padding: 6px 12px; border-radius: 8px;
  background: var(--panel); box-shadow: 0 1px 4px rgba(0, 0, 0, 0.08), 0 0 0 1px var(--line);
  color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.pb-status b { color: var(--ink); font-weight: 600; margin-right: 6px; }
.pb-status:empty { display: none; }
.pb-controls {
  position: fixed; right: 14px; bottom: 14px; z-index: 10;
  display: flex; gap: 2px; padding: 3px; border-radius: 8px;
  background: var(--panel); box-shadow: 0 1px 4px rgba(0, 0, 0, 0.08), 0 0 0 1px var(--line);
}
.pb-controls button {
  border: 0; background: transparent; color: var(--ink);
  min-width: 30px; height: 28px; padding: 0 8px; border-radius: 5px;
  font: 12px/28px var(--font); font-variant-numeric: tabular-nums; cursor: pointer;
}
.pb-controls button:hover { background: rgba(0, 0, 0, 0.06); }
.pb-solo-wrap { display: inline-block; margin: 0; padding: 0; background: #fff; }
.pb-solo-wrap img { display: block; }
</style>
</head>
<body>
<script id="proto-data" type="application/json">${serializedFrames}</script>
<script>
(function () {
  "use strict";
  var MIN_Z = 0.05;
  var MAX_Z = 4;
  var GAP_X = 96;
  var GAP_Y = 200;
  var ROW_MAX = 3200;
  var raw = document.getElementById("proto-data");
  var frames = raw ? JSON.parse(raw.textContent || "[]") : [];
  var soloId = new URLSearchParams(window.location.search).get("solo");

  function clamp(v, a, b) {
    return Math.min(b, Math.max(a, v));
  }

  if (soloId !== null) {
    var target = frames.find(function (f) { return f.id === soloId; });
    document.documentElement.style.overflow = "auto";
    document.body.style.overflow = "auto";
    document.body.style.background = "#ffffff";
    if (!target) {
      document.body.textContent = "No frame with id \\"" + soloId + "\\".";
      return;
    }
    var wrap = document.createElement("div");
    wrap.className = "pb-solo-wrap";
    wrap.setAttribute("data-solo-id", target.id);
    wrap.style.width = target.width + "px";
    wrap.style.height = target.height + "px";
    var img = document.createElement("img");
    img.src = target.dataUri;
    img.alt = target.name;
    img.width = target.width;
    img.height = target.height;
    wrap.appendChild(img);
    document.body.appendChild(wrap);
    return;
  }

  var topbar = document.createElement("header");
  topbar.className = "pb-topbar";
  var h1 = document.createElement("h1");
  h1.className = "pb-title";
  h1.textContent = document.title;
  var jump = document.createElement("nav");
  jump.className = "pb-jump";
  jump.setAttribute("aria-label", "Frames");
  topbar.appendChild(h1);
  topbar.appendChild(jump);

  var viewport = document.createElement("div");
  viewport.className = "pb-viewport";
  viewport.tabIndex = 0;
  viewport.setAttribute("aria-label", "Prototype board. Drag to pan, Ctrl+wheel to zoom, 1 fits all, 0 resets.");
  var world = document.createElement("div");
  world.className = "pb-world";
  viewport.appendChild(world);

  document.body.appendChild(topbar);
  document.body.appendChild(viewport);

  var placed = [];
  var cx = 0;
  var cy = 0;
  var rowH = 0;
  for (var i = 0; i < frames.length; i += 1) {
    var f = frames[i];
    if (cx > 0 && cx + f.width > ROW_MAX) {
      cx = 0;
      cy += rowH + GAP_Y;
      rowH = 0;
    }
    var item = { id: f.id, name: f.name, width: f.width, height: f.height, note: f.note, dataUri: f.dataUri, x: cx, y: cy };
    placed.push(item);
    cx += f.width + GAP_X;
    if (f.height > rowH) rowH = f.height;
  }

  for (var j = 0; j < placed.length; j += 1) {
    (function (it) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = it.name;
      btn.setAttribute("data-jump-id", it.id);
      btn.addEventListener("click", function () { focusItem(it); });
      jump.appendChild(btn);

      var sec = document.createElement("section");
      sec.className = "pb-item";
      sec.setAttribute("data-id", it.id);
      sec.style.setProperty("--fw", String(it.width));
      sec.style.transform = "translate(" + it.x + "px," + it.y + "px)";

      var head = document.createElement("div");
      head.className = "pb-item-head";
      head.title = it.name + " (" + it.width + "x" + it.height + ")";
      var nm = document.createElement("span");
      nm.className = "pb-item-name";
      nm.textContent = it.name;
      var dim = document.createElement("span");
      dim.className = "pb-item-dim";
      dim.textContent = it.width + "x" + it.height;
      var soloLink = document.createElement("a");
      soloLink.className = "pb-item-solo";
      soloLink.href = "?solo=" + encodeURIComponent(it.id);
      soloLink.textContent = "Solo";
      head.appendChild(nm);
      head.appendChild(dim);
      head.appendChild(soloLink);

      var frameEl = document.createElement("div");
      frameEl.className = "pb-frame";
      frameEl.style.width = it.width + "px";
      frameEl.style.height = it.height + "px";
      var im = document.createElement("img");
      im.src = it.dataUri;
      im.alt = it.name;
      im.width = it.width;
      im.height = it.height;
      frameEl.appendChild(im);

      sec.appendChild(head);
      sec.appendChild(frameEl);

      if (it.note) {
        var noteEl = document.createElement("div");
        noteEl.className = "pb-note";
        noteEl.textContent = it.note;
        sec.appendChild(noteEl);
      }

      sec.addEventListener("pointerenter", function () {
        if (it.note) {
          statusBar.textContent = "";
          var b = document.createElement("b");
          b.textContent = it.name;
          statusBar.appendChild(b);
          statusBar.appendChild(document.createTextNode(it.note));
        }
      });

      world.appendChild(sec);
      it.el = sec;
    })(placed[j]);
  }

  var statusBar = document.createElement("div");
  statusBar.className = "pb-status";
  document.body.appendChild(statusBar);

  var cam = { x: 40, y: 56, z: 1 };
  var controls = document.createElement("div");
  controls.className = "pb-controls";
  controls.setAttribute("role", "toolbar");
  controls.setAttribute("aria-label", "Zoom controls");

  function mkBtn(label, aria, fn) {
    var b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.setAttribute("aria-label", aria);
    b.addEventListener("click", fn);
    controls.appendChild(b);
    return b;
  }

  mkBtn("-", "Zoom out", function () { zoomCenter(1 / 1.25); });
  var pctBtn = mkBtn("100%", "Zoom to 100%", function () { zoomCenter(1 / cam.z); });
  mkBtn("+", "Zoom in", function () { zoomCenter(1.25); });
  mkBtn("Fit", "Fit all frames", fitAll);
  mkBtn("Reset", "Reset view", resetView);
  document.body.appendChild(controls);

  function renderCam() {
    var inv = Math.max(1, 1 / cam.z);
    world.style.transform = "translate(" + cam.x + "px," + cam.y + "px) scale(" + cam.z + ")";
    world.style.setProperty("--inv", String(inv));
    world.style.setProperty("--z", String(Math.min(1, cam.z)));
    world.setAttribute("data-compact", cam.z < 0.6 ? "true" : "false");
    for (var m = 0; m < placed.length; m += 1) {
      if (placed[m].el) {
        placed[m].el.setAttribute("data-narrow", placed[m].width * cam.z < 240 ? "true" : "false");
      }
    }
    pctBtn.textContent = Math.round(cam.z * 100) + "%";
  }

  function setCam(x, y, z) {
    cam.x = x;
    cam.y = y;
    cam.z = clamp(z, MIN_Z, MAX_Z);
    renderCam();
  }

  function zoomAt(px, py, nz) {
    var clamped = clamp(nz, MIN_Z, MAX_Z);
    var wx = (px - cam.x) / cam.z;
    var wy = (py - cam.y) / cam.z;
    setCam(px - wx * clamped, py - wy * clamped, clamped);
  }

  function zoomCenter(factor) {
    zoomAt(viewport.clientWidth / 2, viewport.clientHeight / 2, cam.z * factor);
  }

  function fitBox(x0, y0, x1, y1) {
    var pad = 56;
    var vw = Math.max(200, viewport.clientWidth);
    var vh = Math.max(200, viewport.clientHeight);
    var bw = Math.max(1, x1 - x0);
    var bh = Math.max(1, y1 - y0);
    var z = clamp(Math.min((vw - pad * 2) / bw, (vh - pad * 2 - 28) / bh, 1), MIN_Z, MAX_Z);
    var w = bw * z;
    var h = bh * z;
    setCam((vw - w) / 2 - x0 * z, (vh - h) / 2 + 14 - y0 * z, z);
  }

  function fitAll() {
    if (!placed.length) return resetView();
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (var k = 0; k < placed.length; k += 1) {
      var it = placed[k];
      if (it.x < x0) x0 = it.x;
      if (it.y < y0) y0 = it.y;
      if (it.x + it.width > x1) x1 = it.x + it.width;
      if (it.y + it.height > y1) y1 = it.y + it.height;
    }
    fitBox(x0, y0, x1, y1);
  }

  function focusItem(it) {
    fitBox(it.x, it.y, it.x + it.width, it.y + it.height);
  }

  function resetView() {
    setCam(40, 56, 1);
  }

  var panning = null;
  viewport.addEventListener("pointerdown", function (e) {
    if (e.target instanceof Element && e.target.closest("a, button")) return;
    if (e.button !== 0 && e.button !== 1) return;
    e.preventDefault();
    panning = { id: e.pointerId, lx: e.clientX, ly: e.clientY };
    viewport.classList.add("panning");
    try { viewport.setPointerCapture(e.pointerId); } catch (_) {}
  });
  viewport.addEventListener("pointermove", function (e) {
    if (!panning || e.pointerId !== panning.id) return;
    setCam(cam.x + (e.clientX - panning.lx), cam.y + (e.clientY - panning.ly), cam.z);
    panning.lx = e.clientX;
    panning.ly = e.clientY;
  });
  function stopPan(e) {
    if (!panning || (e && e.pointerId !== panning.id)) return;
    try { viewport.releasePointerCapture(panning.id); } catch (_) {}
    panning = null;
    viewport.classList.remove("panning");
  }
  viewport.addEventListener("pointerup", stopPan);
  viewport.addEventListener("pointercancel", stopPan);

  viewport.addEventListener("wheel", function (e) {
    e.preventDefault();
    var r = viewport.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) {
      zoomAt(e.clientX - r.left, e.clientY - r.top, cam.z * Math.exp(-clamp(e.deltaY, -60, 60) * 0.01));
    } else {
      setCam(cam.x - e.deltaX, cam.y - e.deltaY, cam.z);
    }
  }, { passive: false });

  viewport.addEventListener("keydown", function (e) {
    var step = e.shiftKey ? 240 : 60;
    if (e.key === "ArrowLeft") { e.preventDefault(); setCam(cam.x + step, cam.y, cam.z); }
    else if (e.key === "ArrowRight") { e.preventDefault(); setCam(cam.x - step, cam.y, cam.z); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setCam(cam.x, cam.y + step, cam.z); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setCam(cam.x, cam.y - step, cam.z); }
    else if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomCenter(1.25); }
    else if (e.key === "-") { e.preventDefault(); zoomCenter(1 / 1.25); }
    else if (e.key === "1") { e.preventDefault(); fitAll(); }
    else if (e.key === "0") { e.preventDefault(); resetView(); }
  });

  fitAll();
})();
</script>
</body>
</html>
`;
}

export async function runProto(options: {
  readonly manifestPath: string;
  readonly cwd: string;
  readonly outDir?: string;
  readonly storageState?: string;
  readonly lint: boolean;
  readonly boardOverride?: boolean;
  readonly strictPublic: boolean;
}): Promise<ProtoResult> {
  const absManifest = resolve(options.cwd, options.manifestPath);
  if (!existsSync(absManifest)) {
    throw new Error(`Proto manifest does not exist: ${absManifest}`);
  }

  const rawToml = Bun.TOML.parse(readFileSync(absManifest, "utf8"));
  const parsed = ProtoManifestSchema.safeParse(rawToml);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid proto manifest ${absManifest}: ${issues}`);
  }
  const manifest = parsed.data;
  const manifestDir = dirname(absManifest);

  const seenIds = new Set<string>();
  for (const frame of manifest.frames) {
    if (seenIds.has(frame.id)) {
      throw new Error(`Duplicate proto frame id '${frame.id}' in ${absManifest}`);
    }
    seenIds.add(frame.id);
  }

  const outDir = options.outDir
    ? resolve(options.cwd, options.outDir)
    : isAbsolute(manifest.out_dir)
      ? manifest.out_dir
      : resolve(manifestDir, manifest.out_dir);
  const framesDir = join(outDir, "frames");
  mkdirSync(framesDir, { recursive: true });

  const storageStatePath = options.storageState
    ? resolve(options.cwd, options.storageState)
    : manifest.storage_state
      ? isAbsolute(manifest.storage_state)
        ? manifest.storage_state
        : resolve(manifestDir, manifest.storage_state)
      : undefined;

  let initScriptContent: string | undefined;
  if (manifest.init_script) {
    const initPath = isAbsolute(manifest.init_script)
      ? manifest.init_script
      : resolve(manifestDir, manifest.init_script);
    if (!existsSync(initPath)) {
      throw new Error(`Proto init_script does not exist: ${initPath}`);
    }
    initScriptContent = readFileSync(initPath, "utf8");
  }

  const designCtx = resolveDesignContext({
    repoRoot: options.cwd,
    strictPublic: options.strictPublic,
  });
  const selectedProfile = selectProfile(designCtx, undefined, "ui");
  const budget = resolveBudget(selectedProfile.profile);

  const frameResults: ProtoFrameResult[] = [];
  const boardPayloads: BoardFramePayload[] = [];
  const browser = await launchChromium();
  try {
    for (const frame of manifest.frames) {
      const targetUrl = resolveTargetUrl(frame.url, manifestDir);
      const consoleErrors: string[] = [];
      const networkErrors: string[] = [];
      const browserCtx = await browser.newContext({
        viewport: { width: frame.width, height: frame.height },
        deviceScaleFactor: 2,
        bypassCSP: true,
        ...(storageStatePath ? { storageState: storageStatePath } : {}),
      });
      if (initScriptContent) {
        await browserCtx.addInitScript({ content: initScriptContent });
      }
      const page = await browserCtx.newPage();

      page.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push(msg.text().slice(0, 180));
        }
      });
      page.on("pageerror", (err) => {
        consoleErrors.push(String(err).slice(0, 180));
      });
      page.on("requestfailed", (req) => {
        const errText = req.failure()?.errorText ?? "";
        if (!errText.includes("ERR_ABORTED")) {
          networkErrors.push(`${req.url()} ${errText}`.trim());
        }
      });
      page.on("response", (res) => {
        if (res.status() >= 400) {
          networkErrors.push(`${res.status()} ${res.url()}`);
        }
      });

      let navResponse: Awaited<ReturnType<typeof page.goto>> = null;
      try {
        navResponse = await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 15000 });
      } catch {
        navResponse = await page.goto(targetUrl, { waitUntil: "load", timeout: 25000 });
        await page.waitForTimeout(400);
      }

      if (frame.wait_selector) {
        await page.waitForSelector(frame.wait_selector, { timeout: 10000 }).catch(() => {});
      }

      if (frame.inject_css) {
        const cssContent = resolveInlineOrFile(frame.inject_css, manifestDir);
        await page.addStyleTag({ content: cssContent });
      }
      if (frame.inject_js) {
        const jsContent = resolveInlineOrFile(frame.inject_js, manifestDir);
        await page.evaluate((code: string) => {
          // biome-ignore lint/security/noGlobalEval: intentional prototype overlay execution on bypassed-CSP page
          globalThis.eval(code);
        }, jsContent);
      }

      if (frame.wait_ms > 0) {
        await page.waitForTimeout(frame.wait_ms);
      }

      const findings: Finding[] = [];
      if (options.lint) {
        const label =
          frame.width <= 480
            ? "mobile"
            : frame.width <= 900
              ? "tablet"
              : frame.width <= 1120
                ? "tablet-landscape"
                : frame.width <= 1360
                  ? "laptop"
                  : "desktop";
        const evalCfg = buildBrowserEvalConfig(budget, {
          label,
          width: frame.width,
          height: frame.height,
        });
        const rawEval: unknown = await page.evaluate(evaluateDomInPage, evalCfg);
        const parsedEval = RawBrowserEvalSchema.parse(rawEval);
        const seenKeys = new Set<string>();
        collectViewportFindings({
          url: targetUrl,
          fileLabel: frame.id,
          viewportTag: `[${frame.id} ${frame.width}x${frame.height}] `,
          navStatus: navResponse?.status() ?? null,
          consoleErrors,
          networkErrors,
          parsedEval,
          seenKeys,
          allFindings: findings,
        });
      }

      const pngPath = join(framesDir, `${frame.id}.png`);
      await page.screenshot({ path: pngPath, fullPage: false });
      const pngBase64 = readFileSync(pngPath).toString("base64");

      frameResults.push({
        id: frame.id,
        name: frame.name,
        url: targetUrl,
        width: frame.width,
        height: frame.height,
        png: pngPath,
        note: frame.note ?? null,
        findings,
      });

      boardPayloads.push({
        id: frame.id,
        name: frame.name,
        width: frame.width,
        height: frame.height,
        note: frame.note ?? null,
        dataUri: `data:image/png;base64,${pngBase64}`,
      });

      await browserCtx.close();
    }
  } finally {
    await browser.close();
  }

  const emitBoard = options.boardOverride ?? manifest.board;
  let boardHtmlPath: string | null = null;
  if (emitBoard) {
    boardHtmlPath = join(outDir, "board.html");
    const boardHtml = renderProtoBoardHtml({
      title: manifest.title,
      frames: boardPayloads,
    });
    writeFileSync(boardHtmlPath, boardHtml, "utf8");
  }

  const protoJsonPath = join(outDir, "proto.json");
  const result: ProtoResult = {
    manifest: absManifest,
    title: manifest.title,
    out_dir: outDir,
    board_html: boardHtmlPath,
    proto_json: protoJsonPath,
    lint_ran: options.lint,
    frames: frameResults,
  };
  writeFileSync(protoJsonPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  return result;
}
