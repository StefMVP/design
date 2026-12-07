export interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function parseFiniteNumber(token: string): number | null {
  if (!NUMBER_RE.test(token)) return null;
  const n = Number(token);
  return Number.isFinite(n) ? n : null;
}

function parseAlphaToken(token: string): number | null {
  if (token.toLowerCase() === "none") return 0;
  if (token.endsWith("%")) {
    const n = parseFiniteNumber(token.slice(0, -1));
    return n === null ? null : clamp(n / 100, 0, 1);
  }
  const n = parseFiniteNumber(token);
  return n === null ? null : clamp(n, 0, 1);
}

function parseRgbChannel(token: string): number | null {
  if (token.toLowerCase() === "none") return 0;
  if (token.endsWith("%")) {
    const n = parseFiniteNumber(token.slice(0, -1));
    return n === null ? null : clamp((n / 100) * 255, 0, 255);
  }
  const n = parseFiniteNumber(token);
  return n === null ? null : clamp(n, 0, 255);
}

function parseUnitChannel(token: string): number | null {
  if (token.toLowerCase() === "none") return 0;
  if (token.endsWith("%")) {
    const n = parseFiniteNumber(token.slice(0, -1));
    return n === null ? null : clamp(n / 100, 0, 1);
  }
  const n = parseFiniteNumber(token);
  return n === null ? null : clamp(n, 0, 1);
}

function parseOklabAxis(token: string): number | null {
  if (token.toLowerCase() === "none") return 0;
  if (token.endsWith("%")) {
    const n = parseFiniteNumber(token.slice(0, -1));
    return n === null ? null : (n / 100) * 0.4;
  }
  return parseFiniteNumber(token);
}

function parseOklchChroma(token: string): number | null {
  const val = parseOklabAxis(token);
  return val === null ? null : Math.max(0, val);
}

function parseHueDegrees(token: string): number | null {
  const lower = token.toLowerCase();
  if (lower === "none") return 0;
  if (lower.endsWith("deg")) {
    return parseFiniteNumber(lower.slice(0, -3));
  }
  if (lower.endsWith("grad")) {
    const n = parseFiniteNumber(lower.slice(0, -4));
    return n === null ? null : n * 0.9;
  }
  if (lower.endsWith("rad")) {
    const n = parseFiniteNumber(lower.slice(0, -3));
    return n === null ? null : (n * 180) / Math.PI;
  }
  if (lower.endsWith("turn")) {
    const n = parseFiniteNumber(lower.slice(0, -4));
    return n === null ? null : n * 360;
  }
  return parseFiniteNumber(lower);
}

function splitSlashAlpha(body: string): { readonly main: string; readonly alpha: string | null } | null {
  const parts = body.split("/");
  if (parts.length > 2) return null;
  const main = (parts[0] ?? "").trim();
  const alpha = parts.length === 2 ? (parts[1] ?? "").trim() : null;
  if (parts.length === 2 && !alpha) return null;
  return { main, alpha };
}

function linearToSrgbChannel(linear: number): number {
  const clamped = clamp(linear, 0, 1);
  const srgb =
    clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return srgb * 255;
}

function oklabToRgba(L: number, a: number, b: number, alpha: number): RgbaColor {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const linR = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const linG = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const linB = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;

  return {
    r: linearToSrgbChannel(linR),
    g: linearToSrgbChannel(linG),
    b: linearToSrgbChannel(linB),
    a: alpha,
  };
}

function parseRgbFunction(body: string): RgbaColor | null {
  if (body.includes(",")) {
    if (body.includes("/")) return null;
    const parts = body.split(",").map((p) => p.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    const [rRaw, gRaw, bRaw, aRaw] = parts;
    if (!rRaw || !gRaw || !bRaw) return null;
    const r = parseRgbChannel(rRaw);
    const g = parseRgbChannel(gRaw);
    const b = parseRgbChannel(bRaw);
    const a = aRaw === undefined ? 1 : parseAlphaToken(aRaw);
    if (r === null || g === null || b === null || a === null) return null;
    return { r, g, b, a };
  }

  const split = splitSlashAlpha(body);
  if (!split) return null;
  const channels = split.main.split(/\s+/).filter(Boolean);
  if (channels.length !== 3) return null;
  const [rRaw, gRaw, bRaw] = channels;
  if (!rRaw || !gRaw || !bRaw) return null;
  const r = parseRgbChannel(rRaw);
  const g = parseRgbChannel(gRaw);
  const b = parseRgbChannel(bRaw);
  const a = split.alpha === null ? 1 : parseAlphaToken(split.alpha);
  if (r === null || g === null || b === null || a === null) return null;
  return { r, g, b, a };
}

function parseOklchFunction(body: string): RgbaColor | null {
  const split = splitSlashAlpha(body);
  if (!split) return null;
  const channels = split.main.split(/\s+/).filter(Boolean);
  if (channels.length !== 3) return null;
  const [lRaw, cRaw, hRaw] = channels;
  if (!lRaw || !cRaw || !hRaw) return null;
  const L = parseUnitChannel(lRaw);
  const C = parseOklchChroma(cRaw);
  const H = parseHueDegrees(hRaw);
  const alpha = split.alpha === null ? 1 : parseAlphaToken(split.alpha);
  if (L === null || C === null || H === null || alpha === null) return null;
  const hRad = (H * Math.PI) / 180;
  return oklabToRgba(L, C * Math.cos(hRad), C * Math.sin(hRad), alpha);
}

function parseOklabFunction(body: string): RgbaColor | null {
  const split = splitSlashAlpha(body);
  if (!split) return null;
  const channels = split.main.split(/\s+/).filter(Boolean);
  if (channels.length !== 3) return null;
  const [lRaw, aRaw, bRaw] = channels;
  if (!lRaw || !aRaw || !bRaw) return null;
  const L = parseUnitChannel(lRaw);
  const aAxis = parseOklabAxis(aRaw);
  const bAxis = parseOklabAxis(bRaw);
  const alpha = split.alpha === null ? 1 : parseAlphaToken(split.alpha);
  if (L === null || aAxis === null || bAxis === null || alpha === null) return null;
  return oklabToRgba(L, aAxis, bAxis, alpha);
}

function parseColorFunction(body: string): RgbaColor | null {
  const split = splitSlashAlpha(body);
  if (!split) return null;
  const tokens = split.main.split(/\s+/).filter(Boolean);
  if (tokens.length !== 4) return null;
  const [space, rRaw, gRaw, bRaw] = tokens;
  if (!space || !rRaw || !gRaw || !bRaw) return null;
  if (space.toLowerCase() !== "srgb") return null;
  const r = parseUnitChannel(rRaw);
  const g = parseUnitChannel(gRaw);
  const b = parseUnitChannel(bRaw);
  const alpha = split.alpha === null ? 1 : parseAlphaToken(split.alpha);
  if (r === null || g === null || b === null || alpha === null) return null;
  return { r: r * 255, g: g * 255, b: b * 255, a: alpha };
}

export function parseCssColor(raw: string): RgbaColor | null {
  const match = raw.trim().match(/^([a-z]+)\(([^()]*)\)$/i);
  if (!match) return null;
  const fn = (match[1] ?? "").toLowerCase();
  const body = (match[2] ?? "").trim();
  if (!body) return null;

  switch (fn) {
    case "rgb":
    case "rgba":
      return parseRgbFunction(body);
    case "oklch":
      return parseOklchFunction(body);
    case "oklab":
      return parseOklabFunction(body);
    case "color":
      return parseColorFunction(body);
    default:
      return null;
  }
}

export function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const alpha = fg.a + bg.a * (1 - fg.a);
  if (alpha <= 0) {
    return { r: 255, g: 255, b: 255, a: 1 };
  }
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / alpha,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / alpha,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / alpha,
    a: alpha,
  };
}

function linearizeChannel(channel: number): number {
  const s = Math.max(0, Math.min(255, channel)) / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(color: RgbaColor): number {
  const r = linearizeChannel(color.r);
  const g = linearizeChannel(color.g);
  const b = linearizeChannel(color.b);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(fg: RgbaColor, bg: RgbaColor): number {
  const effectiveFg = fg.a < 1 ? compositeOver(fg, bg) : fg;
  const l1 = relativeLuminance(effectiveFg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function isLargeText(fontSizePx: number, fontWeight: number): boolean {
  return fontSizePx >= 24 || (fontSizePx >= 18.66 && fontWeight >= 700);
}

export function requiredContrastRatio(fontSizePx: number, fontWeight: number): number {
  return isLargeText(fontSizePx, fontWeight) ? 3.0 : 4.5;
}
