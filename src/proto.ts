import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { launchChromium } from "./browser.ts";
import { selectProfile } from "./context.ts";
import { resolveDesignContext } from "./plugins.ts";
import { resolveBudget } from "./profiles.ts";
import {
  type Finding,
  type ProtoCallout,
  type ProtoCalloutKind,
  ProtoManifestSchema,
} from "./schemas.ts";
import { collectViewportFindings, RawBrowserEvalSchema } from "./ui-rules.ts";
import { buildBrowserEvalConfig, evaluateDomInPage } from "./ui-snapshot.ts";

export const CALLOUT_RAIL_WIDTH = 310;

export interface ResolvedProtoCallout {
  readonly num: number;
  readonly side: "left" | "right";
  readonly kind: ProtoCalloutKind;
  readonly title: string;
  readonly body: string;
  readonly tx: number;
  readonly ty: number;
  readonly card_y: number;
  readonly anchored_by: "selector" | "fallback" | "coords";
}

export interface ProtoFrameResult {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly png: string;
  readonly annotated_png: string | null;
  readonly annotated_width: number | null;
  readonly note: string | null;
  readonly callouts: readonly ResolvedProtoCallout[];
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
  readonly annotatedDataUri?: string | null;
  readonly annotatedWidth?: number | null;
  readonly annotatedHeight?: number | null;
}

const CALLOUT_KIND_STYLE: Readonly<
  Record<
    ProtoCalloutKind,
    { readonly stroke: string; readonly bg: string; readonly fg: string; readonly label: string }
  >
> = {
  removed: { stroke: "#dc2626", bg: "#fef2f2", fg: "#991b1b", label: "Removed" },
  changed: { stroke: "#d97706", bg: "#fffbeb", fg: "#92400e", label: "Changed" },
  added: { stroke: "#15803d", bg: "#f0fdf4", fg: "#166534", label: "Added" },
  kept: { stroke: "#334155", bg: "#f8fafc", fg: "#334155", label: "Kept" },
};

function clampNum(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function estimateCalloutCardHeight(title: string, body: string): number {
  const titleLines = Math.max(1, Math.ceil(title.length / 24));
  const bodyLines = Math.max(1, Math.ceil(body.length / 36));
  return Math.max(76, 26 + titleLines * 16 + bodyLines * 17 + 16);
}

interface RawAnchoredCallout {
  readonly num: number;
  readonly side: "left" | "right";
  readonly kind: ProtoCalloutKind;
  readonly title: string;
  readonly body: string;
  readonly tx: number;
  readonly ty: number;
  readonly anchored_by: "selector" | "fallback" | "coords";
}

function layoutRailCallouts(
  items: readonly RawAnchoredCallout[],
  frameHeight: number,
  hasHeader: boolean,
): ResolvedProtoCallout[] {
  if (items.length === 0) return [];
  const sorted = [...items].sort((a, b) => a.ty - b.ty || a.num - b.num);
  const topBound = hasHeader ? 114 : 18;
  const bottomBound = frameHeight - 14;
  const gap = 14;

  const placed: { item: RawAnchoredCallout; y: number; h: number }[] = [];
  let cursor = topBound;
  for (const item of sorted) {
    const h = estimateCalloutCardHeight(item.title, item.body);
    const ideal = Math.round(item.ty - 21);
    const y = Math.max(cursor, ideal);
    placed.push({ item, y, h });
    cursor = y + h + gap;
  }

  // Pull up from bottom if last card overflows the frame height
  const last = placed[placed.length - 1];
  if (last && last.y + last.h > bottomBound) {
    last.y = Math.max(topBound, bottomBound - last.h);
    for (let i = placed.length - 2; i >= 0; i -= 1) {
      const cur = placed[i];
      const next = placed[i + 1];
      if (!cur || !next) continue;
      const maxY = next.y - gap - cur.h;
      if (cur.y > maxY) {
        cur.y = Math.max(topBound, maxY);
      }
    }
  }

  return placed.map(({ item, y }) => ({
    num: item.num,
    side: item.side,
    kind: item.kind,
    title: item.title,
    body: item.body,
    tx: item.tx,
    ty: item.ty,
    card_y: Math.round(y),
    anchored_by: item.anchored_by,
  }));
}

export function renderAnnotatedFrameHtml(options: {
  readonly title: string;
  readonly note: string | null;
  readonly uiWidth: number;
  readonly uiHeight: number;
  readonly uiDataUri: string;
  readonly callouts: readonly ResolvedProtoCallout[];
}): { readonly html: string; readonly totalWidth: number } {
  const { title, note, uiWidth, uiHeight, uiDataUri, callouts } = options;
  const leftCalls = callouts.filter((c) => c.side === "left");
  const rightCalls = callouts.filter((c) => c.side === "right");
  const hasLeft = leftCalls.length > 0;
  const hasRight = rightCalls.length > 0;
  const totalWidth =
    uiWidth + (hasLeft ? CALLOUT_RAIL_WIDTH : 0) + (hasRight ? CALLOUT_RAIL_WIDTH : 0);
  const uiX0 = hasLeft ? CALLOUT_RAIL_WIDTH : 0;

  const renderCards = (items: readonly ResolvedProtoCallout[]): string =>
    items
      .map((c) => {
        const st = CALLOUT_KIND_STYLE[c.kind];
        return `<div class="note-card" style="top:${c.card_y}px;border-left:3px solid ${st.stroke};">
  <div class="note-head">
    <span class="num-circle" style="background:${st.stroke};">${c.num}</span>
    <span class="note-title">${escapeHtml(c.title)}</span>
    <span class="note-kind" style="background:${st.bg};color:${st.fg};">${st.label}</span>
  </div>
  <div class="note-body">${escapeHtml(c.body)}</div>
</div>`;
      })
      .join("\n");

  const headerHtml = `<div class="rail-header">
  <div class="rail-title">${escapeHtml(title)}</div>
  ${note ? `<div class="rail-sub">${escapeHtml(note)}</div>` : ""}
</div>`;

  const leftRail = hasLeft
    ? `<aside class="rail">${headerHtml}${renderCards(leftCalls)}</aside>`
    : "";
  const rightRail = hasRight
    ? `<aside class="rail">${hasLeft ? "" : headerHtml}${renderCards(rightCalls)}</aside>`
    : "";

  const leaderParts: string[] = [];
  let leftIdx = 0;
  let rightIdx = 0;
  for (const c of callouts) {
    const st = CALLOUT_KIND_STYLE[c.kind];
    const tx = uiX0 + c.tx;
    const ty = c.ty;
    const sy = c.card_y + 21;
    let sx: number;
    let elbowX: number;
    if (c.side === "left") {
      sx = CALLOUT_RAIL_WIDTH - 14;
      elbowX = uiX0 - 4 - leftIdx * 4;
      leftIdx += 1;
    } else {
      sx = uiX0 + uiWidth + 14;
      elbowX = uiX0 + uiWidth + 4 + rightIdx * 4;
      rightIdx += 1;
    }
    const d = `M ${sx} ${sy} L ${elbowX} ${sy} L ${elbowX} ${ty} L ${tx} ${ty}`;
    leaderParts.push(
      `<path d="${d}" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linejoin="round" stroke-linecap="round" opacity="0.9" />`,
    );
    leaderParts.push(
      `<path d="${d}" fill="none" stroke="${st.stroke}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" />`,
    );
    leaderParts.push(
      `<circle cx="${tx}" cy="${ty}" r="5.5" fill="${st.stroke}" stroke="#ffffff" stroke-width="2" />`,
    );
  }

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  width: ${totalWidth}px;
  height: ${uiHeight}px;
  overflow: hidden;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  color: #0f172a;
  background: #f4f5f7;
  position: relative;
}
.stage { position: relative; width: ${totalWidth}px; height: ${uiHeight}px; display: flex; }
.ui-frame {
  position: relative;
  width: ${uiWidth}px;
  height: ${uiHeight}px;
  overflow: hidden;
  background: #ffffff;
  border-left: ${hasLeft ? "1px solid #cbd5e1" : "none"};
  border-right: ${hasRight ? "1px solid #cbd5e1" : "none"};
  flex-shrink: 0;
}
.ui-shot { display: block; width: ${uiWidth}px; height: ${uiHeight}px; }
.rail {
  position: relative;
  width: ${CALLOUT_RAIL_WIDTH}px;
  height: ${uiHeight}px;
  background: #f8fafc;
  padding: 18px 16px;
  flex-shrink: 0;
}
.rail-header { padding-bottom: 12px; border-bottom: 1px solid #e2e8f0; margin-bottom: 12px; }
.rail-title { font-size: 15px; font-weight: 700; color: #0f172a; line-height: 1.25; }
.rail-sub { font-size: 11.5px; color: #64748b; margin-top: 4px; line-height: 1.4; }
.note-card {
  position: absolute; left: 14px; right: 14px;
  background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px;
  padding: 10px 11px 10px 12px; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
}
.note-head { display: flex; align-items: center; gap: 7px; margin-bottom: 4px; }
.num-circle {
  width: 22px; height: 22px; border-radius: 999px;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 12px; font-weight: 800; color: #ffffff; flex-shrink: 0;
}
.note-title { font-size: 12.5px; font-weight: 700; color: #0f172a; line-height: 1.25; }
.note-kind {
  margin-left: auto; font-size: 10px; font-weight: 700;
  padding: 1px 6px; border-radius: 999px; white-space: nowrap;
}
.note-body { font-size: 11.5px; color: #475569; line-height: 1.42; padding-left: 29px; }
.leaders {
  position: absolute; inset: 0;
  width: ${totalWidth}px; height: ${uiHeight}px;
  pointer-events: none; z-index: 80;
}
</style>
</head>
<body>
<div class="stage">
  ${leftRail}
  <div class="ui-frame">
    <img class="ui-shot" src="${uiDataUri}" alt="${escapeHtml(title)}" width="${uiWidth}" height="${uiHeight}" />
  </div>
  ${rightRail}
  <svg class="leaders" viewBox="0 0 ${totalWidth} ${uiHeight}" xmlns="http://www.w3.org/2000/svg">${leaderParts.join("")}</svg>
</div>
</body>
</html>`;

  return { html, totalWidth };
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
    var soloShowAnn = Boolean(target.annotatedDataUri) && new URLSearchParams(window.location.search).get("annotations") !== "0";
    var soloW = soloShowAnn && target.annotatedWidth ? target.annotatedWidth : target.width;
    var soloH = soloShowAnn && target.annotatedHeight ? target.annotatedHeight : target.height;
    var wrap = document.createElement("div");
    wrap.className = "pb-solo-wrap";
    wrap.setAttribute("data-solo-id", target.id);
    wrap.style.width = soloW + "px";
    wrap.style.height = soloH + "px";
    var img = document.createElement("img");
    img.src = soloShowAnn && target.annotatedDataUri ? target.annotatedDataUri : target.dataUri;
    img.alt = target.name;
    img.width = soloW;
    img.height = soloH;
    wrap.appendChild(img);
    document.body.appendChild(wrap);
    return;
  }

  var hasAnnotated = frames.some(function (f) { return Boolean(f.annotatedDataUri); });
  var showAnnotations = hasAnnotated;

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
  viewport.setAttribute("aria-label", "Prototype board. Drag to pan, Ctrl+wheel to zoom, 1 fits all, 0 resets, A toggles annotations.");
  var world = document.createElement("div");
  world.className = "pb-world";
  viewport.appendChild(world);

  document.body.appendChild(topbar);
  document.body.appendChild(viewport);

  function frameDims(f) {
    if (showAnnotations && f.annotatedDataUri) {
      return {
        w: f.annotatedWidth || f.baseWidth || f.width,
        h: f.annotatedHeight || f.baseHeight || f.height,
        src: f.annotatedDataUri
      };
    }
    return { w: f.baseWidth || f.width, h: f.baseHeight || f.height, src: f.dataUri };
  }

  var placed = [];
  for (var i = 0; i < frames.length; i += 1) {
    var f = frames[i];
    var dims = frameDims(f);
    placed.push({
      id: f.id,
      name: f.name,
      baseWidth: f.width,
      baseHeight: f.height,
      width: dims.w,
      height: dims.h,
      note: f.note,
      dataUri: f.dataUri,
      annotatedDataUri: f.annotatedDataUri || null,
      annotatedWidth: f.annotatedWidth || null,
      annotatedHeight: f.annotatedHeight || null,
      x: 0,
      y: 0
    });
  }

  function layoutPlaced() {
    var cx = 0;
    var cy = 0;
    var rowH = 0;
    for (var p = 0; p < placed.length; p += 1) {
      var it = placed[p];
      var d = frameDims(it);
      it.width = d.w;
      it.height = d.h;
      if (cx > 0 && cx + it.width > ROW_MAX) {
        cx = 0;
        cy += rowH + GAP_Y;
        rowH = 0;
      }
      it.x = cx;
      it.y = cy;
      cx += it.width + GAP_X;
      if (it.height > rowH) rowH = it.height;
      if (it.el) {
        it.el.style.setProperty("--fw", String(it.width));
        it.el.style.transform = "translate(" + it.x + "px," + it.y + "px)";
        it.headEl.title = it.name + " (" + it.width + "x" + it.height + ")";
        it.dimEl.textContent = it.width + "x" + it.height;
        it.frameEl.style.width = it.width + "px";
        it.frameEl.style.height = it.height + "px";
        it.imgEl.src = d.src;
        it.imgEl.width = it.width;
        it.imgEl.height = it.height;
      }
    }
  }
  layoutPlaced();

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
      im.src = frameDims(it).src;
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
      it.headEl = head;
      it.dimEl = dim;
      it.frameEl = frameEl;
      it.imgEl = im;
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
  var annBtn = null;
  function updateAnnBtn() {
    if (!annBtn) return;
    annBtn.textContent = showAnnotations ? "Annotations: On [A]" : "Annotations: Off [A]";
    annBtn.setAttribute("aria-pressed", showAnnotations ? "true" : "false");
    world.setAttribute("data-annotations", showAnnotations ? "on" : "off");
  }
  function toggleAnnotations() {
    if (!hasAnnotated) return;
    showAnnotations = !showAnnotations;
    layoutPlaced();
    updateAnnBtn();
    fitAll();
  }
  if (hasAnnotated) {
    annBtn = mkBtn("Annotations: On [A]", "Toggle callout annotations (A)", toggleAnnotations);
    annBtn.setAttribute("data-toggle-annotations", "true");
    updateAnnBtn();
  }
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

  function handleKey(e) {
    if (e.target instanceof Element && e.target.closest("input, textarea, select")) return;
    var step = e.shiftKey ? 240 : 60;
    if (e.key === "ArrowLeft") { e.preventDefault(); setCam(cam.x + step, cam.y, cam.z); }
    else if (e.key === "ArrowRight") { e.preventDefault(); setCam(cam.x - step, cam.y, cam.z); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setCam(cam.x, cam.y + step, cam.z); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setCam(cam.x, cam.y - step, cam.z); }
    else if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomCenter(1.25); }
    else if (e.key === "-") { e.preventDefault(); zoomCenter(1 / 1.25); }
    else if (e.key === "1") { e.preventDefault(); fitAll(); }
    else if (e.key === "0") { e.preventDefault(); resetView(); }
    else if (e.key === "a" || e.key === "A") { e.preventDefault(); toggleAnnotations(); }
  }
  viewport.addEventListener("keydown", handleKey);
  document.addEventListener("keydown", function (e) {
    if (e.target === viewport) return;
    if (e.key === "a" || e.key === "A") {
      handleKey(e);
    }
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

      const shouldLint = options.lint || frame.callouts.length > 0;
      const findings: Finding[] = [];
      if (shouldLint) {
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

      // Resolve callout anchors from the live pure UI DOM before compositing rails
      const rawAnchored: RawAnchoredCallout[] = [];
      for (let idx = 0; idx < frame.callouts.length; idx += 1) {
        const callout: ProtoCallout | undefined = frame.callouts[idx];
        if (!callout) continue;
        const num = callout.num ?? idx + 1;
        let tx = 0;
        let ty = 0;
        let side: "left" | "right" = "right";
        let anchoredBy: "selector" | "fallback" | "coords" = "coords";

        if (callout.selector) {
          const loc = page.locator(callout.selector).first();
          const hasMatch = (await loc.count().catch(() => 0)) > 0;
          const box = hasMatch ? await loc.boundingBox({ timeout: 500 }).catch(() => null) : null;
          if (box && (box.width > 0 || box.height > 0)) {
            const centerX = box.x + box.width / 2;
            const centerY = box.y + box.height / 2;
            side =
              callout.side === "auto"
                ? centerX < frame.width / 2
                  ? "left"
                  : "right"
                : callout.side;
            const edgeX = side === "left" ? box.x : box.x + box.width;
            tx = Math.round(clampNum(edgeX, 4, frame.width - 4));
            ty = Math.round(clampNum(centerY, 8, frame.height - 8));
            anchoredBy = "selector";
          } else if (callout.x !== undefined && callout.y !== undefined) {
            side =
              callout.side === "auto"
                ? callout.x < frame.width / 2
                  ? "left"
                  : "right"
                : callout.side;
            tx = Math.round(clampNum(callout.x, 4, frame.width - 4));
            ty = Math.round(clampNum(callout.y, 8, frame.height - 8));
            anchoredBy = "fallback";
          } else {
            throw new Error(
              `Proto frame '${frame.id}' callout #${num} ("${callout.title}") selector "${callout.selector}" matched no visible element and has no fallback x/y`,
            );
          }
        } else if (callout.x !== undefined && callout.y !== undefined) {
          side =
            callout.side === "auto"
              ? callout.x < frame.width / 2
                ? "left"
                : "right"
              : callout.side;
          tx = Math.round(clampNum(callout.x, 4, frame.width - 4));
          ty = Math.round(clampNum(callout.y, 8, frame.height - 8));
          anchoredBy = "coords";
        }

        rawAnchored.push({
          num,
          side,
          kind: callout.kind,
          title: callout.title,
          body: callout.body,
          tx,
          ty,
          anchored_by: anchoredBy,
        });
      }

      const pngPath = join(framesDir, `${frame.id}.png`);
      await page.screenshot({ path: pngPath, fullPage: false });
      const pngBase64 = readFileSync(pngPath).toString("base64");
      const pureDataUri = `data:image/png;base64,${pngBase64}`;

      await browserCtx.close();

      let annotatedPngPath: string | null = null;
      let annotatedWidth: number | null = null;
      let annotatedDataUri: string | null = null;
      let resolvedCallouts: ResolvedProtoCallout[] = [];

      if (rawAnchored.length > 0) {
        const leftRaw = rawAnchored.filter((c) => c.side === "left");
        const rightRaw = rawAnchored.filter((c) => c.side === "right");
        const hasLeft = leftRaw.length > 0;
        const leftResolved = layoutRailCallouts(leftRaw, frame.height, hasLeft);
        const rightResolved = layoutRailCallouts(rightRaw, frame.height, !hasLeft);
        resolvedCallouts = [...leftResolved, ...rightResolved].sort((a, b) => a.num - b.num);

        const rendered = renderAnnotatedFrameHtml({
          title: frame.name,
          note: frame.note ?? null,
          uiWidth: frame.width,
          uiHeight: frame.height,
          uiDataUri: pureDataUri,
          callouts: resolvedCallouts,
        });
        annotatedWidth = rendered.totalWidth;

        const annCtx = await browser.newContext({
          viewport: { width: rendered.totalWidth, height: frame.height },
          deviceScaleFactor: 2,
        });
        const annPage = await annCtx.newPage();
        await annPage.setContent(rendered.html, { waitUntil: "load" });
        annotatedPngPath = join(framesDir, `${frame.id}-annotated.png`);
        await annPage.screenshot({ path: annotatedPngPath, fullPage: false });
        const annBase64 = readFileSync(annotatedPngPath).toString("base64");
        annotatedDataUri = `data:image/png;base64,${annBase64}`;
        await annCtx.close();
      }

      frameResults.push({
        id: frame.id,
        name: frame.name,
        url: targetUrl,
        width: frame.width,
        height: frame.height,
        png: pngPath,
        annotated_png: annotatedPngPath,
        annotated_width: annotatedWidth,
        note: frame.note ?? null,
        callouts: resolvedCallouts,
        findings,
      });

      boardPayloads.push({
        id: frame.id,
        name: frame.name,
        width: frame.width,
        height: frame.height,
        note: frame.note ?? null,
        dataUri: pureDataUri,
        annotatedDataUri,
        annotatedWidth,
        annotatedHeight: annotatedDataUri ? frame.height : null,
      });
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
  const lintRan = options.lint || manifest.frames.some((f) => f.callouts.length > 0);
  const result: ProtoResult = {
    manifest: absManifest,
    title: manifest.title,
    out_dir: outDir,
    board_html: boardHtmlPath,
    proto_json: protoJsonPath,
    lint_ran: lintRan,
    frames: frameResults,
  };
  writeFileSync(protoJsonPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  return result;
}
